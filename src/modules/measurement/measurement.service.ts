import {
  Injectable,
  BadRequestException,
  InternalServerErrorException,
  Logger,
  UnauthorizedException,
  ServiceUnavailableException,
  ConflictException,
} from '@nestjs/common';
import { GradioService } from './gradio.service';
import { CloudinaryService } from '../cloudinary/cloudinary.service';
import { handle_file } from '@gradio/client';
import { writeFileSync, unlinkSync, existsSync, mkdirSync } from 'fs';
import { join } from 'path';
import { TokenService } from '../wallets/token.service';
import { PlatformService } from '../platform/platform.service';
import { GenerateOutfitRequestDto } from './dto/generate-outfit.dto';
import { buildMetadataFromConfig } from './util/metadata-builder';
import { buildPrompt } from './util/constructionBuilder';
import { orderGenerationImages, singlePieceNote } from './util/generation-images';
import { StyleLibraryService } from '../style-library/style-library.service';
import { VideoPipelineSwaggerDto } from './dto/video-pipeline.dto';
import { correctPrediction } from './body-corrections';
import { applyBodyShape, hasBodyShape } from './body-shape';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { User } from '../ums/schemas/user.schema';
import { claimFreeEstimate, hasFreeEstimate, releaseFreeEstimate } from './free-estimate';
import {
  AutoMaskPredictBodyDto,
  AutoMaskSwaggerDto,
} from './dto/auto-mask-predict.dto';
import { AvatarDto } from './dto/avatar.dto';
import { EditGarmentDto } from './dto/edit-image.dto';
import { RunPredictBodyDto } from './dto/run-predict.dto';
import { ScanUnreadableError, scanResultUsable, toScanResult } from './scan-result';
import { ScanFileStore } from './scan-file.store';
import { spaceEndpoint, withTimeout } from './space-endpoint';
import { SilhouetteScanJob } from './dto/silhouette-scan.dto';

/** What a shopper reads when the studio could not draw the back of a design. */
export const BACK_VIEW_NOT_DRAWN_MESSAGE =
  "We couldn't draw the back of this design, so you haven't been charged for it. You can try again, or describe the back in your notes to the tailor.";

@Injectable()
export class MeasurementService {
  private readonly logger = new Logger(MeasurementService.name);
  private readonly hbm = 'Qlozet/hybrid_body_measurement_mask';
  private readonly ig = 'Qlozet/qlozet-image-generator-memory';
  private readonly ie = 'Qlozet/Image-editor';
  constructor(
    private readonly gradio: GradioService,
    private readonly cloudinary: CloudinaryService,
    private readonly tokenService: TokenService,
    private readonly platformService: PlatformService,
    private readonly styleLibrary: StyleLibraryService,
    private readonly scanFiles: ScanFileStore,
    @InjectModel(User.name) private readonly userModel: Model<User>,
  ) {}

  /**
   * What this shopper's next quick estimate costs in tokens: 0 when the
   * price setting is 0 or their first (free) estimate is unused.
   */
  async estimateCost(customer?: string): Promise<{ cost: number; free_first: boolean }> {
    const settings = await this.platformService.getSettings();
    const price = Number(settings.run_prediction_token_price ?? 0);
    if (price <= 0) return { cost: 0, free_first: false };
    const free = await hasFreeEstimate(this.userModel as any, customer);
    return { cost: free ? 0 : price, free_first: free };
  }

  async generateOutfitImageFromConfig(params: GenerateOutfitRequestDto) {
    try {
      const { config, user_prompt, reference_image_urls = [] } = params;
      const metadataObj = buildMetadataFromConfig(config);
      const view = config.view ?? 'front';
      const client = await this.gradio.getClient(this.ig);

      // The generator only "sees" images passed via image_inputs/image_uploads.
      // The chosen fabric (plus inspiration/silhouette) lives in
      // metadata.references, so feed those in as real image inputs too. The
      // fabric goes first and the prompt says which picture is the fabric and
      // which are style references, or the model keeps the reference's fabric.
      const metadataRefs: string[] = Array.isArray(metadataObj.references)
        ? metadataObj.references
        : [];
      const images = orderGenerationImages({
        referenceUrls: reference_image_urls,
        metadataRefs,
        fabricUrl: metadataObj.fabric?.use_reference_image ? config.fabricRefId : null,
        bottomFabricUrl: metadataObj.bottom_fabric?.use_reference_image ? config.bottomFabricRefId : null,
        bottomPiece:
          config.bottomPiece ?? (/two_piece/.test(config.garmentType ?? '') ? 'trousers' : null),
      });
      const allReferenceUrls = images.urls;
      metadataObj.image_roles = images.roles;
      const metadataJson = JSON.stringify(metadataObj);
      const pieceNote = singlePieceNote(
        config.garmentType,
        images.roles.some((r) => r.role === 'style'),
      );
      const prompt = buildPrompt(user_prompt, [images.note, pieceNote].filter(Boolean).join(' '));

      // Download all reference images and convert to blob for Gradio
      let imageUploads: any[] = [];
      for (const url of allReferenceUrls) {
        try {
          // Use handle_file for proper Gradio file handling
          const fileRef = await handle_file(url);
          imageUploads.push(fileRef);
          this.logger.log(`Added reference image via handle_file: ${url}`);
        } catch (err) {
          this.logger.warn(`Failed to handle reference image: ${url} — ${err?.message}`);
        }
      }

      // Log what we're sending to Gradio
      this.logger.log(`Gradio /generate_handler call:`);
      this.logger.log(`  prompt: ${prompt}`);
      if (images.note) this.logger.log(`  image roles: ${images.note}`);
      this.logger.log(`  view: ${view}`);
      this.logger.log(`  image_inputs: ${allReferenceUrls.join(',') || '(empty)'}`);
      this.logger.log(`  image_uploads: ${imageUploads.length} file(s)`);
      this.logger.log(`  metadata_json_str: ${metadataJson}`);
      // gpt-image-1 was shut down by OpenAI on 23 Oct 2026. The Space only
      // accepts the models in its dropdown (gpt-image-2 is its default), so
      // the next change is a secret, not a deploy: OUTFIT_IMAGE_MODEL.
      const imageModel = process.env.OUTFIT_IMAGE_MODEL || 'gpt-image-2';
      this.logger.log(`  provider: openai, model: ${imageModel}`);

      const result = await client.predict('/generate_handler', {
        prompt,
        view,
        image_inputs: allReferenceUrls.join(',') || '',
        image_uploads: imageUploads,
        metadata_json_str: metadataJson,
        provider: 'openai',
        model: imageModel,
      });

      this.logger.log(`Gradio result keys: ${JSON.stringify(Object.keys(result))}`);
      this.logger.log(`Gradio result.data length: ${result.data?.length}`);

      // Return generated image — result.data[0] is data URL, result.data[1] is image path
      const dataUrl = result.data[0] as string;
      const base64 = dataUrl.replace(/^data:image\/png;base64,/, '');
      const uploadResult = (await this.cloudinary.uploadBase64(
        base64,
        'outfits',
      )) as { fileUrl: string };
      this.logger.log(`Outfit generation completed successfully: ${uploadResult?.fileUrl ?? '(no url)'}`);

      // Off by default. Laying the real swatch flat gives exact motifs but
      // loses the drape: the model's own render bends stripes around
      // gathers, wraps and trains, which reads far better for most fabrics.
      // Kept behind EXACT_FABRIC_AFTER_GENERATE=true for prints the model
      // can't copy; the intended home is an opt-in "match fabric exactly".
      const fabricUrl =
        process.env.EXACT_FABRIC_AFTER_GENERATE === 'true' &&
        !config?.bottomFabricRefId &&
        typeof config?.fabricRefId === 'string' && /^https?:\/\//i.test(config.fabricRefId)
          ? config.fabricRefId
          : null;
      if (fabricUrl && uploadResult?.fileUrl) {
        const exact = await this.applyExactFabric(uploadResult.fileUrl, fabricUrl, 'auto');
        if (exact) return exact;
      }
      return uploadResult;
    } catch (error) {
      this.logger.error(`Outfit generation error: ${JSON.stringify(error, null, 2)}`);
      this.logger.error(`Error message: ${error?.message || 'unknown'}`);
      this.logger.error(`Error stage: ${error?.stage || 'unknown'}`);
      throw new Error(`Failed to generate outfit image: ${error?.message || error?.stage || 'unknown error'}`);
    }
  }

  /**
   * Put a real fabric on a design with a transparent background, no AI: the
   * image editor tiles the swatch inside the garment's outline, lit by its
   * own folds. `scope` 'auto' replaces the print only where it already shows
   * (e.g. the kaftan, not plain trousers); 'all' covers the whole garment.
   * Returns the uploaded result, or null if anything fails (the caller keeps
   * what it had), including an editor that doesn't have this endpoint yet.
   */
  async applyExactFabric(
    designUrl: string,
    fabricUrl: string,
    scope: 'auto' | 'all' = 'auto',
  ): Promise<{ fileUrl: string } | null> {
    try {
      const client = await this.gradio.getClient(this.ie);
      const result = await client.predict('/apply_fabric_from_urls', {
        base_url: designUrl,
        fabric_url: fabricUrl,
        scope,
        repeats_down: 5,
      });
      const b64 = (result?.data?.[2] as string) || '';
      if (!b64) {
        this.logger.warn(`Exact fabric skipped: ${(result?.data?.[1] as string) || 'no image'}`);
        return null;
      }
      return (await this.cloudinary.uploadBase64(b64, 'outfits')) as { fileUrl: string };
    } catch (e) {
      this.logger.warn(`Exact fabric skipped: ${e?.message || e}`);
      return null;
    }
  }

  async runPrediction(body: RunPredictBodyDto) {
    const { business, customer } = body;
    // A shopper's first estimate is free (free-estimate.ts), given back if
    // the estimate fails.
    let usedFreeEstimate = false;
    try {
      const settings = await this.platformService.getSettings();
      // This is the no-photo estimate: a tabular model that costs nothing to
      // run. Its price is a platform setting; at 0 nobody is asked for tokens
      // for the one path that is meant to be the easy way in.
      const price = Number(settings.run_prediction_token_price ?? 0);
      if (price > 0 && !business) {
        usedFreeEstimate = await claimFreeEstimate(this.userModel as any, customer);
      }
      if (price > 0 && !usedFreeEstimate) {
        const tokenBalance = await this.tokenService.balance(business, customer);
        if (tokenBalance < price) {
          throw new BadRequestException(
            'Insufficient tokens, please fund your wallet',
          );
        }
        // Pre-deduct tokens BEFORE the Gradio call.
        // MongoDB connection is fresh now; after Gradio it may go stale.
        await this.tokenService.spend('prediction', business, customer);
      }

      const client = await this.gradio.getClient(this.hbm);

      this.logger.log(
        `Running prediction: height=${body.height_cm}, weight=${body.weight}, gender=${body.gender}`,
      );

      const result = await client.predict('//run_predict', {
        model_choice: 'Tabular (LightGBM)',
        front_image: null,
        side_image: null,
        height_cm: Number(body.height_cm) || 175,
        weight: Number(body.weight) || 0,
        gender: body.gender || '',
      });

      this.logger.log(
        `Prediction result shape: ${JSON.stringify(Object.keys(result || {}))}`,
      );
      this.logger.log(
        `result.data length: ${result?.data?.length}, result.data[0] type: ${typeof result?.data?.[0]}`,
      );

      this.logger.log('Prediction completed successfully');

      // //run_predict returns [DataFrame, File]: the rich { cm, in, derived }
      // payload arrives as a DOWNLOADABLE FILE component — fetch and parse it,
      // falling back to the DataFrame output.
      const payload = await this.extractPrediction(result?.data, 0);
      // The model knows height, weight and gender; the person knows where
      // their weight sits. Nudge the output by their own description.
      const shape = {
        build: body.build,
        stomach: body.stomach,
        shoulders: body.shoulders,
        legs: body.legs,
        thighs: body.thighs,
      };
      return hasBodyShape(shape) ? applyBodyShape(payload, shape) : payload;
    } catch (error) {
      if (usedFreeEstimate) {
        await releaseFreeEstimate(this.userModel as any, customer).catch(() => undefined);
      }
      // Re-throw known NestJS exceptions with correct HTTP status
      if (error instanceof BadRequestException) throw error;

      const errMsg =
        error?.message ||
        error?.detail ||
        (typeof error === 'string' ? error : JSON.stringify(error));
      this.logger.error(`Prediction failed: ${errMsg}`, error?.stack);
      throw new Error(`Prediction Error: ${errMsg}`);
    }
  }

  /** A prediction ready to use: read off the Space's outputs, short parts corrected. */
  private async extractPrediction(data: any, fallbackIndex: number): Promise<any> {
    return correctPrediction(await this.readPrediction(data, fallbackIndex));
  }

  /**
   * Resolve a Gradio prediction result to the rich { cm, in, derived } JSON.
   * The Space returns it as a downloadable FILE component ({path, url}), not
   * an inline object — so it has to be fetched (with auth: private Space) and
   * parsed. Falls back to the output at `fallbackIndex` (the DataFrame).
   */
  private async readPrediction(
    data: any,
    fallbackIndex: number,
  ): Promise<any> {
    const outputs: any[] = Array.isArray(data) ? data : [];

    // Direct payload object — schema v2 arrives as a gr.JSON output (third
    // element). Match v1 (cm/derived) and v2+ (measurements/schema_version) —
    // v3 will drop the cm/in maps, so don't key on those alone.
    const rich = outputs.find(
      (o) =>
        o &&
        typeof o === 'object' &&
        !Array.isArray(o) &&
        ((o as any).schema_version ||
          Array.isArray((o as any).measurements) ||
          (o as any).cm ||
          (o as any).derived),
    );
    if (rich) return rich;

    // Specifically the JSON file — mask/image outputs are FileData with URLs
    // too, so match on extension/mime, not merely "has a URL".
    const looksJson = (o: any) =>
      /\.json($|\?)/i.test(o.url ?? '') ||
      /\.json$/i.test(o.orig_name ?? '') ||
      /json/i.test(o.mime_type ?? '');
    const fileRef = outputs.find(
      (o) =>
        o &&
        typeof o === 'object' &&
        typeof (o as any).url === 'string' &&
        (o as any).url.startsWith('http') &&
        looksJson(o),
    );
    if (fileRef) {
      try {
        const resp = await fetch((fileRef as any).url, {
          headers: {
            Authorization: `Bearer hf_${process.env.HUGGING_FACE_TOKEN}`,
          },
        });
        if (resp.ok) {
          const json: any = await resp.json();
          if (json && (json.cm || json.derived)) {
            this.logger.log(
              `Parsed predictions JSON file (derived=${
                Array.isArray(json.derived) ? json.derived.length : 0
              })`,
            );
            return json;
          }
        } else {
          this.logger.warn(
            `Predictions JSON fetch returned ${resp.status} — falling back to the DataFrame output.`,
          );
        }
      } catch (e: any) {
        this.logger.warn(
          `Failed to fetch predictions JSON file: ${e?.message} — falling back to the DataFrame output.`,
        );
      }
    }

    return outputs[fallbackIndex];
  }

  async autoMaskPredict(params: AutoMaskSwaggerDto) {
    try {
      const { gender, bg, front, side, height_cm, weight, business, customer } =
        params;

      // Uncomment this when token logic is ready:
      const [settings, tokenBalance] = await Promise.all([
        this.platformService.getSettings(),
        this.tokenService.balance(business, customer),
      ]);

      if (tokenBalance < settings.image_measurement_token_price) {
        throw new BadRequestException(
          'Insufficient tokens, please fund your wallet',
        );
      }

      const client = await this.gradio.getClient(this.hbm);

      const result = await client.predict('//_auto_mask_and_predict_url', {
        model_choice: 'Hybrid (CNN+Tabular)',
        method: 'hybrid',
        bg_url: bg || null,
        front_url: front,
        side_url: side || null,
        height_cm: Number(height_cm) || 175,
        weight: Number(weight) || 0,
        gender,
        mp_t: 0.1,
        de_top: 0.3,
        de_bottom: 0.1,
        t_boost: 1.1,
      });

      // [0] front mask, [1] side mask, [2] DataFrame, [3] predictions JSON
      // file — same treatment as run-prediction so the photo-scan path also
      // carries the derived tailoring measurements. Checked before charging:
      // a scan that found no body costs nothing.
      const scan = toScanResult(await this.extractPrediction(result?.data, 2));
      if (!scanResultUsable(scan)) throw new ScanUnreadableError();
      await this.tokenService.spend('image', business, customer);
      // Photos sent through us are held in memory only (scan-file links);
      // just the old Cloudinary uploads need deleting.
      await Promise.all(
        [bg, side, front]
          .filter((file) => !!file && /res\.cloudinary\.com/.test(file))
          .map(async (file) => {
            const publicId = this.cloudinary.getCloudinaryPublicId(file);
            await this.cloudinary.deleteFile(publicId);
          }),
      );

      return scan;
    } catch (error) {
      // Expected and safe errors
      if (
        error instanceof ScanUnreadableError ||
        error instanceof BadRequestException ||
        error instanceof UnauthorizedException ||
        error instanceof ConflictException
      ) {
        throw error;
      }

      // Gradio / model errors
      if (
        error?.message?.includes('gradio') ||
        error?.message?.includes('predict')
      ) {
        throw new InternalServerErrorException(
          'Model prediction failed. Please try again.',
        );
      }

      // Generic fallback
      throw new InternalServerErrorException(
        'Failed to process image measurement.',
      );
    }
  }

  /**
   * Measure from two silhouettes the phone cut out itself (no photo, no
   * video). Same model as the video and photo scans: the Hybrid CNN+tabular
   * on a front and a side mask. Charged only when it found a body.
   */
  async silhouettePredict(job: SilhouetteScanJob) {
    const front = this.scanFiles.get(job.front_token);
    const side = this.scanFiles.get(job.side_token);
    if (!front || !side) {
      throw new BadRequestException('The scan expired before it was measured. Please scan again.');
    }
    const priceKey = job.kind === 'photo' ? 'image' : 'video';
    const settings = await this.platformService.getSettings();
    const price =
      priceKey === 'image'
        ? settings.image_measurement_token_price
        : settings.video_measurement_token_price;
    const balance = await this.tokenService.balance(job.business, job.customer);
    if (balance < price) {
      throw new BadRequestException('Insufficient tokens, please fund your wallet');
    }

    let client = await this.gradio.getClient(this.hbm);
    let endpoint = spaceEndpoint(client, 'run_predict');
    if (!endpoint) {
      // The connection is cached; reconnect once in case the Space changed.
      this.gradio.clearClient(this.hbm);
      client = await this.gradio.getClient(this.hbm);
      endpoint = spaceEndpoint(client, 'run_predict');
    }
    if (!endpoint) {
      throw new Error('The measurement model is unavailable (no run_predict route).');
    }
    const result = await withTimeout<any>(
      client.predict(endpoint, {
        model_choice: 'Hybrid (CNN+Tabular)',
        front_image: this.gradio.bufferToBlob(front, 'image/png'),
        side_image: this.gradio.bufferToBlob(side, 'image/png'),
        height_cm: Number(job.height_cm),
        weight: Number(job.weight) || null,
        gender: job.gender || '',
      }),
      3 * 60 * 1000,
      'Measuring took too long. Please try again.',
    );

    // [0] DataFrame, [1] predictions JSON file, [2] schema v2 payload.
    const scan = toScanResult(await this.extractPrediction(result?.data, 0));
    if (!scanResultUsable(scan)) throw new ScanUnreadableError();
    await this.tokenService.spend(priceKey, job.business, job.customer);
    this.logger.log('Silhouette scan measured');
    return scan;
  }

  async generateAvatar(params: AvatarDto) {
    if (!params.pred_json)
      throw new BadRequestException('Prediction JSON file is required');
    const client = await this.gradio.getClient(this.hbm);

    const result = await client.predict('/_avatar_from_last_preds', {
      out_json_path: this.gradio.bufferToBlob(
        params.pred_json.buffer,
        'application/json',
      ),
      ui_gender: params.ui_gender,
    });

    const saved = await this.gradio.saveFile(result.data, 'tmp/avatars');
    return { avatar_file: result.data, saved_path: saved };
  }

  async videoPipeline(params: VideoPipelineSwaggerDto) {
    const {
      video_url,
      business,
      customer,
      method,
      mp_t,
      height_cm,
      weight,
      want_back,
      want_mesh_flag,
      gender,
    } = params;
    try {
      const [settings, tokenBalance] = await Promise.all([
        this.platformService.getSettings(),
        this.tokenService.balance(business, customer),
      ]);
      if (tokenBalance < settings.video_measurement_token_price) {
        throw new BadRequestException(
          'Insufficient tokens, please fund your wallet',
        );
      }

      const client = await this.gradio.getClient(this.hbm);

      // The back view and the 3D mesh feed nothing we keep — and every frame
      // the Space returns sits in its file cache — so neither is asked for.
      void want_back;
      void want_mesh_flag;
      const result = await client.predict('/_video_pipeline_url', {
        video_url,
        method: method || 'mp',
        mp_t: Number(mp_t) || 0.12,
        height_cm: Number(height_cm) || 175,
        model_choice: 'Hybrid (CNN+Tabular)',
        want_back: false,
        weight_val: Number(weight) || 0,
        gender_val: gender || '',
        want_mesh_flag: false,
      });

      // [4] DataFrame, [8] predictions JSON file, [9] schema v2 payload.
      const scan = toScanResult(await this.extractPrediction(result?.data, 4));
      if (!scanResultUsable(scan)) throw new ScanUnreadableError();
      await this.tokenService.spend('video', business, customer);
      this.logger.log('Video pipeline prediction completed successfully');
      return scan;
    } catch (error) {
      this.logger.error('Video pipeline error:', error.message);
      if (error instanceof ScanUnreadableError || error instanceof BadRequestException) throw error;
      throw new InternalServerErrorException(
        `The scan didn't go through: ${error.message}`,
      );
    }
  }
  // The editor's garment_type and fit are fixed Gradio dropdowns — any other
  // value hard-errors, and the choice lists change over time. Since this is an
  // EDIT of the real product photo, the garment structure and fit are already
  // visible in the base image, so we pin the dropdowns to safe neutral values
  // and let the base image + the flexible metadata_json/style_notes carry every
  // specific (garment name, fit, styles, fabric, accessories, add-ons).
  private static readonly SAFE_GARMENT_TYPE = 'generic clothing item';
  private static readonly SAFE_FIT = 'tailored';

  /**
   * client.predict, made safe. The Gradio client runs the call inside an
   * async Promise executor: asking for an endpoint the Space doesn't have
   * throws there, which escapes as an unhandled rejection (it crashed the
   * server) and leaves predict's promise pending for ever. So check the
   * endpoint first, and give up after a time limit.
   */
  private async safePredict(
    spaceId: string,
    endpoint: string,
    data: Record<string, unknown>,
    timeoutMs = 4 * 60 * 1000,
  ): Promise<any> {
    const name = endpoint.replace(/^\//, '');
    const has = (c: any) =>
      !c?.api_map || typeof c.api_map !== 'object' || name in c.api_map;
    let client = await this.gradio.getClient(spaceId);
    if (!has(client)) {
      // The connection is cached; the Space may have gained the endpoint
      // since. Reconnect once before giving up.
      this.gradio.clearClient(spaceId);
      client = await this.gradio.getClient(spaceId);
      if (!has(client)) {
        throw new ServiceUnavailableException(
          `The image editor doesn't have /${name} yet. It needs the latest Space update.`,
        );
      }
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        client.predict(endpoint, data),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new ServiceUnavailableException('The image editor took too long. Please try again.')),
            timeoutMs,
          );
        }),
      ]);
    } catch (err) {
      // A failed or timed-out call often means the connection went stale (the
      // Space restarted): the next call reconnects instead of hanging again.
      this.gradio.clearClient(spaceId);
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async editGarmentWithImageEditor(payload: EditGarmentDto) {
    try {
      const {
        base_image_url,
        fabric_image_url = '',
        accessory_image_url = '',
        addon_image_url = '',
        garment_type = "women's flare mini dress",
        base_color = '',
        pattern = '',
        fit = 'tailored',
        style_notes = '',
        metadata_json,
        view = 'front',
        business,
        customer,
      } = payload;

      if (!base_image_url) {
        throw new BadRequestException('base_image_url is required');
      }
      // NOTE: token gating + deduction is owned by the controller
      // (edit-garment-image checks balance and pre-deducts before queuing).
      // This method must NOT re-check or re-spend, otherwise the job is
      // double-charged, and a customer who paid their exact balance would
      // fail the redundant check here.
      // Fold the real garment name + fit into the free-form notes (the dropdowns
      // are pinned to neutral values below). The base image + metadata_json carry
      // the rest, so nothing the customer picked is lost.
      const enrichedNotes = [
        garment_type ? `Garment: ${garment_type}` : '',
        fit ? `Fit: ${fit}` : '',
        style_notes,
      ]
        .filter(Boolean)
        .join(' | ');

      // The back view has its own endpoint: the normal edit rules ("keep the
      // camera angle, change only what's asked") would fight turning it round.
      const result = view === 'back'
        ? await this.safePredict(this.ie, '/back_view_from_urls', {
            base_url: base_image_url,
            fabric_url: fabric_image_url || '',
            style_notes: enrichedNotes,
          })
        : await this.safePredict(this.ie, '/edit_product_image_from_urls', {
            base_url: base_image_url,
            fabric_url: fabric_image_url || '',
            accessory_url: accessory_image_url || '',
            addon_url: addon_image_url || '',
            garment_type: MeasurementService.SAFE_GARMENT_TYPE,
            base_color,
            pattern,
            fit: MeasurementService.SAFE_FIT,
            style_notes: enrichedNotes,
            metadata_json: metadata_json ? JSON.stringify(metadata_json) : '',
            model_name: 'gemini-2.5-flash-image',
            aspect_ratio: '1:1',
            resolution: '1K',
          });

      // Extract results

      const editedImagePath = result?.data?.[0] as string;
      const statusText = (result?.data?.[1] as string) || '';
      const base64Image = (result?.data?.[2] as string) || '';
      // The editor checks each back view and returns none rather than a second
      // front. Failing the job gives the tokens back (see OutfitProcessor).
      if (!editedImagePath && statusText.includes('BACK_VIEW_NOT_DRAWN')) {
        throw new ServiceUnavailableException(BACK_VIEW_NOT_DRAWN_MESSAGE);
      }
      if (!editedImagePath) {
        throw new InternalServerErrorException(
          `Image editor returned no image. Status: ${statusText}`,
        );
      }

      const uploadedImage = await this.cloudinary.uploadBase64(
        base64Image,
        'outfits',
      );

      // Tokens were already deducted by the controller before queuing — do not
      // spend again here (would double-charge).
      this.logger.log('Edit garment completed successfully');
      return uploadedImage;
    } catch (error) {
      console.error('IMAGE EDIT ERROR:', error);

      if (
        error instanceof BadRequestException ||
        error instanceof UnauthorizedException ||
        error instanceof ServiceUnavailableException
      ) {
        throw error;
      }

      throw new InternalServerErrorException(
        'Image editing failed. Please try again.',
      );
    }
  }

  /**
   * Upload a raw buffer to Cloudinary and return the URL.
   * Used by the controller to persist file uploads before queueing.
   */
  async uploadBufferToCloudinary(
    buffer: Buffer,
    mimetype: string,
  ): Promise<string> {
    const base64 = buffer.toString('base64');
    const result: any = await this.cloudinary.uploadBase64(base64, 'references');
    return result.secure_url || result.url;
  }

  // ════════════════════════════════════════════════════════════════
  //  ANALYZE REFERENCE IMAGE
  // ════════════════════════════════════════════════════════════════

  /**
   * Analyze a reference image using Gradio /analyze_handler.
   * Returns a suggested prompt and extracted metadata JSON.
   */
  async analyzeReferenceImage(params: {
    imageUrl?: string;
    imageBlob?: Blob;
    provider?: string;
    model?: string;
  }) {
    try {
      const client = await this.gradio.getClient(this.ig);

      // Build image input — either from uploaded blob or URL download
      let imageNp: Blob;
      if (params.imageBlob) {
        imageNp = params.imageBlob;
        this.logger.log(`Using uploaded blob (${imageNp.size} bytes)`);
      } else if (params.imageUrl) {
        const response = await fetch(params.imageUrl);
        const buffer = await response.arrayBuffer();
        imageNp = new Blob([buffer], { type: 'image/png' });
        this.logger.log(`Downloaded reference image (${buffer.byteLength} bytes)`);
      } else {
        throw new BadRequestException('Either image_url or file upload is required');
      }

      const provider = params.provider || process.env.ANALYZE_PROVIDER || 'openai';
      const model = params.model || process.env.ANALYZE_MODEL || 'gpt-5.5';

      this.logger.log(`Gradio /analyze_handler call: provider=${provider}, model=${model}`);

      const result = await client.predict('/analyze_handler', {
        image_np: imageNp,
        image_url: params.imageUrl || '',
        provider,
        model,
      });

      // result.data[0] = suggested prompt (string)
      // result.data[1] = extracted metadata (JSON string)
      const suggestedPrompt = result.data[0] as string;
      const metadataRaw = result.data[1] as string;

      let metadata: Record<string, any>;
      try {
        metadata = JSON.parse(metadataRaw);
      } catch {
        this.logger.warn(`Failed to parse metadata JSON, using raw string`);
        metadata = { raw: metadataRaw };
      }

      this.logger.log(`Analysis complete: prompt=${suggestedPrompt.slice(0, 80)}...`);

      return { suggested_prompt: suggestedPrompt, metadata };
    } catch (error) {
      this.logger.error(`Analyze reference error: ${error?.message || error}`);
      throw new InternalServerErrorException(
        `Failed to analyze reference image: ${error?.message || 'unknown error'}`,
      );
    }
  }

  /**
   * Match extracted metadata fields to platform style IDs.
   * Returns a map of category → matched style info.
   */
  async matchMetadataToStyles(
    metadata: Record<string, any>,
  ): Promise<Record<string, any>> {
    // Get all active platform styles
    const styles = await this.styleLibrary.findAllActive();

    const matched: Record<string, any> = {};

    // Map metadata field names to style categories
    const fieldToCategoryMap: Record<string, string> = {
      neckline: 'neckline',
      sleeve: 'sleeve',
      sleeve_style: 'sleeve',
      collar: 'collar',
      collar_style: 'collar',
      skirt_style: 'skirt',
      skirt: 'skirt',
      trouser_style: 'trouser',
      trouser: 'trouser',
      silhouette: 'full_body',
      bodice: 'bodice',
      bodice_fit: 'bodice',
      hemline: 'hemline',
      back: 'back',
      back_detail: 'back',
    };

    // Look inside construction sub-object if present, otherwise use top-level
    const construction = metadata.construction || metadata;

    for (const [field, category] of Object.entries(fieldToCategoryMap)) {
      const value = construction[field];
      if (!value || typeof value !== 'string') continue;
      if (matched[category]) continue; // already matched this category

      const valueLower = value.toLowerCase();

      // Find best match: exact name → alias → partial contains
      const match = styles.find((s: any) => {
        if (s.category !== category) return false;
        const nameLower = s.name.toLowerCase();
        // Exact name match
        if (nameLower === valueLower) return true;
        // Alias match
        if (s.aliases?.some((a: string) => a.toLowerCase() === valueLower)) return true;
        // Partial match (either direction)
        if (nameLower.includes(valueLower) || valueLower.includes(nameLower)) return true;
        return false;
      });

      if (match) {
        matched[category] = {
          style_id: (match as any)._id?.toString(),
          style_name: match.name,
          style_code: match.style_code,
          image_url: match.image_url,
          matched_from: value,
        };
      }
    }

    return matched;
  }
}
