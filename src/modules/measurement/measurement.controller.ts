import {
  Controller,
  Post,
  UseInterceptors,
  UploadedFile,
  UploadedFiles,
  Body,
  UseGuards,
  ValidationPipe,
  UsePipes,
  Req,
  HttpException,
  HttpStatus,
  BadRequestException,
  Get,
  Param,
  Patch,
  Delete,
} from '@nestjs/common';
import { FileInterceptor, FilesInterceptor } from '@nestjs/platform-express';
import { MeasurementService } from './measurement.service';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard, RolesGuard } from 'src/common/guards';
import { RunPredictBodyDto, RunPredictSwaggerDto } from './dto/run-predict.dto';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import { AutoMaskSwaggerDto } from './dto/auto-mask-predict.dto';
import { VideoPipelineSwaggerDto } from './dto/video-pipeline.dto';
import { Public } from 'src/common/decorators/public.decorator';
import * as multer from 'multer';
import { Roles } from 'src/common/decorators/roles.decorator';
import {
  GarmentConfigDto,
  GenerateOutfitRequestDto,
} from './dto/generate-outfit.dto';
import { OutfitQueueService } from './outfit-queue.service';
import { Throttle } from '@nestjs/throttler';
import {
  MeasurementPhotoService,
  PHOTO_MAX_BYTES,
} from './measurement-photo.service';
import { PlatformService } from '../platform/platform.service';
import { TokenService } from '../wallets/token.service';
import { UserService } from '../ums/services';
import {
  ActiveMeasurementSetDto,
  AddMeasurementSetDto,
  UpdateMeasurementSetDto,
} from './dto/user-measurement.dto';
import { EditGarmentDto } from './dto/edit-image.dto';
import { JobStatusService } from './job-status.service';
import { EDIT_JOB_TYPE, GenerationGate, OUTFIT_JOB_TYPE } from './generation-gate';
import { UserType } from '../ums/schemas';
import { ScanFileStore, isPng } from './scan-file.store';
import { SilhouetteScanDto } from './dto/silhouette-scan.dto';

/** A silhouette PNG is a few KB; anything near this is not a silhouette. */
const SILHOUETTE_MAX_BYTES = 2 * 1024 * 1024;

@Controller('measurements')
@ApiTags('Measurements')
@ApiBearerAuth('access-token')
@UseGuards(JwtAuthGuard, RolesGuard)
@UsePipes(new ValidationPipe({ transform: true }))
export class MeasurementController {
  constructor(
    private readonly measurement: MeasurementService,
    private readonly outfitService: OutfitQueueService,
    private readonly jobService: JobStatusService,
    private readonly platformService: PlatformService,
    private readonly tokenService: TokenService,
    private readonly userService: UserService,
    private readonly measurementPhoto: MeasurementPhotoService,
    private readonly scanFiles: ScanFileStore,
    private readonly generationGate: GenerationGate,
  ) {}

  /** What the next quick estimate costs this shopper (0 = free). */
  @Roles(UserType.CUSTOMER)
  @Get('estimate-cost')
  async estimateCost(@Req() req: any) {
    return this.measurement.estimateCost(req.user?.id);
  }

  @Roles(UserType.CUSTOMER)
  @ApiBody({
    description: 'Run predict with front and side images',
    type: RunPredictBodyDto,
  })
  @Post('run-prediction')
  async runPredict(@Body() body: RunPredictBodyDto, @Req() req: any) {
    try {
      const business = req.business?.id;
      const customer = req.user?.id;

      // Call Gradio synchronously — tabular prediction is fast (~1-2s).
      // Bypasses BullMQ queue to avoid MongoDB stale-connection issues on Fly.io.
      const result = await this.measurement.runPrediction({
        ...body,
        business,
        customer,
      });

      return result;
    } catch (error) {
      throw new HttpException(
        error.message || 'Prediction failed',
        error.status || HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  @Roles(UserType.CUSTOMER)
  @Post('auto-mask-prediction')
  async autoMask(@Body() body: AutoMaskSwaggerDto, @Req() req: any) {
    try {
      const business = req.business?.id;
      const customer = req.user?.id;
      const [settings, tokenBalance] = await Promise.all([
        this.platformService.getSettings(),
        this.tokenService.balance(business, customer),
      ]);

      if (tokenBalance < settings.image_measurement_token_price) {
        throw new BadRequestException(
          'Insufficient tokens, please fund your wallet',
        );
      }
      return this.outfitService.queueAutoMask({
        ...body,
        business: req.business?.id,
        customer: req.user?.id,
      });
    } catch (error) {
      throw new HttpException(
        error.message || 'Auto mask prediction failed',
        error.status || HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  @Roles(UserType.CUSTOMER)
  @ApiBody({ type: VideoPipelineSwaggerDto })
  @Post('video-pipeline')
  async videoPipeline(@Body() body: VideoPipelineSwaggerDto, @Req() req: any) {
    try {
      const business = req.business?.id;
      const customer = req.user?.id;
      const [settings, tokenBalance] = await Promise.all([
        this.platformService.getSettings(),
        this.tokenService.balance(business, customer),
      ]);
      if (tokenBalance < settings.video_measurement_token_price) {
        throw new BadRequestException(
          'Insufficient tokens, please fund your wallet',
        );
      }
      return this.outfitService.queueVideoPipeline({
        ...body,
        business,
        customer,
      });
    } catch (error) {
      console.error('Video pipeline controller error:', error);
      throw new HttpException(
        error.message || 'Video processing failed',
        error.status || HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  // Body scan from two silhouettes the phone cut out (front and side): no
  // photo or video ever leaves the phone, and the silhouettes are held in
  // memory only until the model has read them — never stored.
  @Roles(UserType.CUSTOMER)
  @Post('silhouette-scan')
  @Throttle({ short: { limit: 1, ttl: 3000 }, long: { limit: 30, ttl: 3600000 } })
  @UseInterceptors(
    FileFieldsInterceptor(
      [
        { name: 'front', maxCount: 1 },
        { name: 'side', maxCount: 1 },
      ],
      { storage: multer.memoryStorage(), limits: { fileSize: SILHOUETTE_MAX_BYTES } },
    ),
  )
  @ApiConsumes('multipart/form-data')
  @ApiOperation({
    summary: 'Measure from front and side silhouettes',
    description:
      "Send `front` and `side` as PNG silhouettes (white person on black) plus height_cm, weight, gender and kind ('scan' or 'photo'). Returns a job_id; poll GET /measurements/job/:job_id. The result is { measurements (cm), tailoring_meta, inputs }, ready to save with method 'scan' or 'photo'.",
  })
  async silhouetteScan(
    @Body() body: SilhouetteScanDto,
    @Req() req: any,
    @UploadedFiles()
    files: { front?: Express.Multer.File[]; side?: Express.Multer.File[] } = {},
  ) {
    const front = files?.front?.[0]?.buffer;
    const side = files?.side?.[0]?.buffer;
    if (!isPng(front) || !isPng(side)) {
      throw new BadRequestException('Send the front and side silhouettes as PNG images.');
    }
    const business = req.business?.id;
    const customer = req.user?.id;
    const kind = body.kind === 'photo' ? 'photo' : 'scan';
    const settings = await this.platformService.getSettings();
    const price =
      kind === 'photo'
        ? settings.image_measurement_token_price
        : settings.video_measurement_token_price;
    if ((await this.tokenService.balance(business, customer)) < price) {
      throw new BadRequestException('Insufficient tokens, please fund your wallet');
    }
    if (!this.scanFiles.hasRoom(front!.length + side!.length)) {
      throw new HttpException(
        'Scans are busy right now. Please try again in a minute.',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
    const front_token = this.scanFiles.put(front!);
    const side_token = this.scanFiles.put(side!);
    try {
      return await this.outfitService.queueSilhouetteScan({
        front_token,
        side_token,
        height_cm: body.height_cm,
        weight: body.weight,
        gender: body.gender,
        kind,
        business,
        customer,
      });
    } catch (error) {
      this.scanFiles.release([front_token, side_token]);
      throw error;
    }
  }

  @Roles(UserType.CUSTOMER)
  @Post('avatar')
  @UseInterceptors(FileInterceptor('pred_json'))
  async avatar(
    @UploadedFile() json: Express.Multer.File,
    @Body('ui_gender') ui_gender: string = 'neutral',
  ) {
    try {
      if (!json) {
        throw new BadRequestException('Prediction JSON file is required');
      }

      return await this.measurement.generateAvatar({
        ui_gender,
        pred_json: json,
      });
    } catch (error) {
      throw new HttpException(
        error.message || 'Avatar generation failed',
        error.status || HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  // PLATFORM: admins generate for design templates — no token wallet, no charge.
  @Roles(UserType.CUSTOMER, UserType.PLATFORM)
  @Post('generate-outfit')
  @ApiBody({
    description: 'Generate outfit using image URLs',
    schema: {
      type: 'object',
      properties: {
        config: {
          type: 'object',
          description: 'Garment configuration object',
          example: {
            garmentType: 'dress',
            gender: 'female',
            view: 'front',
            occasion: 'wedding',
            aestheticKeywords: ['elegant', 'modern'],
            fit: 'tailored',
            fitNotes: 'Slightly loose at waist',
            fabricRefId: 'fabric_12345',
            embroideryRefId: 'embro_98765',
            hasStrictEmbroidery: false,
            measurementProfile: {
              height: 165,
              bust: 90,
              waist: 70,
              hips: 95,
            },
            constructionSelections: {
              neckline: 'V-neck',
              sleeve_style: 'short sleeve',
            },
            inspirationImageUrls: [
              'https://example.com/image1.jpg',
              'https://example.com/image2.jpg',
            ],
            silhouetteImageUrl: 'https://example.com/silhouette.jpg',
          },
        },
        userPrompt: {
          type: 'string',
          description: 'Optional user prompt',
          example: 'Make it elegant and modern',
        },
        reference_image_urls: {
          type: 'array',
          description: 'Image URLs instead of uploaded files',
          items: { type: 'string', format: 'url' },
          example: [
            'https://res.cloudinary.com/.../img1.jpg',
            'https://res.cloudinary.com/.../img2.jpg',
          ],
        },
      },
    },
  })
  async generateOutfit(
    @Body('config') config: GarmentConfigDto,
    @Req() req: any,
    @Body('userPrompt') userPrompt?: string,
    @Body('reference_image_urls') reference_image_urls?: string[],
  ) {
    const business = req.business?.id;
    const customer = req.user?.id;

    // Platform admins generate template imagery for the whole marketplace —
    // they have no token wallet and are not billed.
    const actor = customer ? await this.userService.findById(customer) : null;
    const isPlatformAdmin = actor?.type === UserType.PLATFORM;

    const payload: GenerateOutfitRequestDto = {
      config,
      user_prompt: userPrompt,
      reference_image_urls,
    };

    // Carry business/customer so a failed job can refund the pre-charged tokens.
    const queue = (charged: number) =>
      this.outfitService.queueOutfitGeneration({
        ...payload,
        business,
        customer,
        // Nothing was charged, so a failure refunds nothing.
        unbilled: isPlatformAdmin || charged === 0 || undefined,
        // What was taken: refunded exactly if the job fails, and what makes
        // the design count for design_order_token_reward if it is ordered.
        charged_tokens: charged,
      });

    // Admins build several templates at once; they are never charged.
    if (isPlatformAdmin) return queue(0);

    // One design at a time per shopper: a double click, a second tab or a
    // second device is refused before it is charged.
    return this.generationGate.run(OUTFIT_JOB_TYPE, { business, customer }, async () => {
      const [settings, tokenBalance] = await Promise.all([
        this.platformService.getSettings(),
        this.tokenService.balance(business, customer),
      ]);
      const charged = Number(settings.outfit_generation_token_price) || 0;
      if (tokenBalance < charged) {
        throw new BadRequestException(
          'Insufficient tokens, please fund your wallet',
        );
      }

      // Pre-deduct tokens before queuing
      if (charged > 0) {
        await this.tokenService.spend('outfit', business, customer, charged);
      }
      try {
        return await queue(charged);
      } catch (e) {
        // Charged but never queued: give the tokens back.
        await this.tokenService.refund('outfit', business, customer, charged).catch(() => undefined);
        throw e;
      }
    });
  }

  // PLATFORM: admins analyze references while building templates — free.
  @Roles(UserType.CUSTOMER, UserType.PLATFORM)
  @Post('analyze-reference')
  @UseInterceptors(FileInterceptor('file'))
  @ApiConsumes('multipart/form-data', 'application/json')
  @ApiOperation({
    summary: 'Analyze a reference image to extract style metadata and suggested prompt',
    description:
      'Upload a reference photo or provide a Cloudinary URL. ' +
      'Returns a jobId — poll GET /measurement/job/:jobId for the result. ' +
      'Result contains: suggested_prompt, metadata, matched_styles (mapped to platform style IDs).',
  })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        file: {
          type: 'string',
          format: 'binary',
          description: 'Reference image file (JPEG/PNG)',
        },
        image_url: {
          type: 'string',
          description: 'Cloudinary URL of the reference image (alternative to file upload)',
          example: 'https://res.cloudinary.com/.../reference.jpg',
        },
        provider: {
          type: 'string',
          description: 'AI provider',
          default: 'openai',
        },
        model: {
          type: 'string',
          description: 'AI model for analysis',
          default: 'gpt-5.5',
        },
      },
    },
  })
  async analyzeReference(
    @UploadedFile() file: Express.Multer.File,
    @Body('image_url') imageUrl?: string,
    @Body('provider') provider?: string,
    @Body('model') model?: string,
    @Req() req?: any,
  ) {
    if (!file && !imageUrl) {
      throw new BadRequestException('Provide either a file upload or image_url');
    }

    // Token check — platform admins analyze for template curation, unbilled.
    const business = req?.business?.id;
    const customer = req?.user?.id;
    const analyzeActor = customer
      ? await this.userService.findById(customer)
      : null;
    if (analyzeActor?.type !== UserType.PLATFORM) {
      const [settings, tokenBalance] = await Promise.all([
        this.platformService.getSettings(),
        this.tokenService.balance(business, customer),
      ]);

      const price = (settings as any).analyze_reference_token_price ?? 10;
      if (tokenBalance < price) {
        throw new BadRequestException(
          'Insufficient tokens, please fund your wallet',
        );
      }

      // Pre-deduct tokens before queuing
      await this.tokenService.spend('analyze', business, customer);
    }

    // If file uploaded, upload to Cloudinary first to get a stable URL
    let finalImageUrl = imageUrl;
    if (file) {
      const uploaded = await this.measurement.uploadBufferToCloudinary(
        file.buffer,
        file.mimetype,
      );
      finalImageUrl = uploaded;
    }

    return this.outfitService.queueAnalyzeReference({
      imageUrl: finalImageUrl,
      provider,
      model,
      business,
      customer,
      unbilled: analyzeActor?.type === UserType.PLATFORM || undefined,
    });
  }

  // Fill the manual form from a photo of a measurement book (or a PDF).
  // Reads only: nothing is saved, and the file is not stored.
  @Roles(UserType.CUSTOMER)
  @Post('read-photo')
  @Throttle({ short: { limit: 1, ttl: 2000 }, long: { limit: 10, ttl: 3600000 } })
  @UseInterceptors(
    FileInterceptor('file', {
      storage: multer.memoryStorage(),
      limits: { fileSize: PHOTO_MAX_BYTES },
    }),
  )
  @ApiConsumes('multipart/form-data')
  @ApiOperation({
    summary: 'Read measurements from a photo or PDF',
    description:
      "Returns each person's values in cm per field (with what was written and whether it read clearly), plus anything it couldn't place. The shop fills the manual form; the customer checks and saves with method 'photo'.",
  })
  @ApiBody({
    schema: {
      type: 'object',
      properties: { file: { type: 'string', format: 'binary' } },
    },
  })
  async readPhoto(@UploadedFile() file: Express.Multer.File) {
    const reading = await this.measurementPhoto.read(
      MeasurementPhotoService.media(file),
    );
    return {
      message: reading.is_measurements
        ? 'Check the numbers we filled in before you save.'
        : "We couldn't find measurements in that photo.",
      data: reading,
    };
  }

  // PLATFORM: admins refine template images and draw their backs — free.
  @Roles(UserType.CUSTOMER, UserType.PLATFORM)
  @Post('edit-garment-image')
  async editGarmentImage(@Body() payload: EditGarmentDto, @Req() req: any) {
    const business = req.business?.id;
    const customer = req.user?.id;

    const actor = customer ? await this.userService.findById(customer) : null;
    const isPlatformAdmin = actor?.type === UserType.PLATFORM;

    // A back view has its own price (back_view_token_price, falling back to
    // the edit price when unset).
    const feature = payload.view === 'back' ? 'back_view' : 'edit';
    const queue = (charged: number) =>
      this.outfitService.queueEditGarmentGeneration({
        ...payload,
        business,
        customer,
        // Nothing was charged, so a failure refunds nothing.
        unbilled: isPlatformAdmin || charged === 0 || undefined,
        // What was taken, so a failed job gives back exactly that even if the
        // admin changes the price while it runs.
        charged_tokens: charged,
      });

    // Admins build template imagery in parallel; they are never charged.
    if (isPlatformAdmin) return queue(0);

    // One change at a time per shopper (refine, back view, product
    // customization): a double tap, second tab or second device is refused
    // before it is charged.
    return this.generationGate.run(EDIT_JOB_TYPE, { business, customer }, async () => {
      const [price, tokenBalance] = await Promise.all([
        this.tokenService.priceFor(feature),
        this.tokenService.balance(business, customer),
      ]);
      const charged = Number(price) || 0;
      if (tokenBalance < charged) {
        throw new BadRequestException(
          'Insufficient tokens, please fund your wallet',
        );
      }

      // Pre-deduct tokens before queuing
      if (charged > 0) {
        await this.tokenService.spend(feature, business, customer, charged);
      }
      try {
        return await queue(charged);
      } catch (e) {
        // Charged but never queued: give back exactly what was taken.
        if (charged > 0) {
          await this.tokenService
            .refund(feature, business, customer, charged)
            .catch(() => undefined);
        }
        throw e;
      }
    });
  }

  @Post('users')
  @ApiOperation({ summary: 'Add a new measurement set for a user' })
  @ApiResponse({ status: 201, type: ActiveMeasurementSetDto })
  async addMeasurement(@Body() dto: AddMeasurementSetDto, @Req() req: any) {
    return this.userService.addMeasurementSet(req.user.id, dto);
  }
  @Roles(UserType.CUSTOMER)
  @Get('users/active')
  @ApiOperation({ summary: 'Get active measurement set for a user' })
  @ApiResponse({ status: 200, type: ActiveMeasurementSetDto })
  @ApiResponse({ status: 404, description: 'User not found' })
  @ApiResponse({ status: 400, description: 'No active measurement set found' })
  async getActiveMeasurements(@Req() req: any) {
    return this.userService.getActiveMeasurementSet(req.user.id);
  }

  @Roles(UserType.CUSTOMER)
  @Get('users/sets')
  @ApiOperation({ summary: 'Get all saved measurement sets for a user' })
  @ApiResponse({
    status: 200,
    description: 'List of all measurement sets',
  })
  @ApiResponse({ status: 404, description: 'User not found' })
  async getAllMeasurementSets(@Req() req: any) {
    return this.userService.getAllMeasurementSets(req.user.id);
  }

  @Roles(UserType.CUSTOMER)
  @Get('users/sets/:name')
  @ApiOperation({ summary: 'Get a specific measurement set by name' })
  @ApiParam({ name: 'name', description: 'Name of the measurement set' })
  @ApiResponse({
    status: 200,
    description: 'Measurement set details',
    type: ActiveMeasurementSetDto,
  })
  @ApiResponse({ status: 404, description: 'Measurement set not found' })
  async getMeasurementSetByName(
    @Param('name') name: string,
    @Req() req: any,
  ) {
    return this.userService.getMeasurementSetByName(req.user.id, name);
  }

  @Roles(UserType.CUSTOMER)
  @Patch('users/sets/:name/activate')
  @ApiOperation({ summary: 'Set a measurement set as the active one' })
  @ApiParam({ name: 'name', description: 'Name of the measurement set to activate' })
  @ApiResponse({ status: 200, description: 'Measurement set activated' })
  @ApiResponse({ status: 404, description: 'Measurement set not found' })
  async activateMeasurementSet(
    @Param('name') name: string,
    @Req() req: any,
  ) {
    return this.userService.setActiveMeasurementSet(req.user.id, name);
  }

  @Roles(UserType.CUSTOMER)
  @Patch('users/sets/:name')
  @ApiOperation({ summary: 'Update a measurement set by name' })
  @ApiParam({ name: 'name', description: 'Name of the measurement set to update' })
  @ApiResponse({ status: 200, description: 'Measurement set updated' })
  @ApiResponse({ status: 404, description: 'Measurement set not found' })
  async updateMeasurementSet(
    @Param('name') name: string,
    @Body() dto: UpdateMeasurementSetDto,
    @Req() req: any,
  ) {
    return this.userService.updateMeasurementSet(req.user.id, name, dto);
  }

  @Roles(UserType.CUSTOMER)
  @Delete('users/sets/:name/fit-notes/:area')
  @ApiOperation({ summary: 'Remove one fit note from a measurement set' })
  @ApiParam({ name: 'name', description: 'Name of the measurement set' })
  @ApiParam({ name: 'area', description: 'The note to remove, e.g. sleeve_length' })
  async removeFitNote(
    @Param('name') name: string,
    @Param('area') area: string,
    @Req() req: any,
  ) {
    return this.userService.removeFitNote(req.user.id, name, area);
  }

  @Roles(UserType.CUSTOMER)
  @Delete('users/sets/:name')
  @ApiOperation({ summary: 'Delete a measurement set by name' })
  @ApiParam({ name: 'name', description: 'Name of the measurement set to delete' })
  @ApiResponse({ status: 200, description: 'Measurement set deleted' })
  @ApiResponse({ status: 404, description: 'Measurement set not found' })
  async deleteMeasurementSet(
    @Param('name') name: string,
    @Req() req: any,
  ) {
    return this.userService.deleteMeasurementSet(req.user.id, name);
  }

  @Public()
  @Get('job/:job_id')
  async getJobStatus(@Param('job_id') jobId: string) {
    return await this.jobService.findByJobId(jobId);
  }

  /* ═══════════════════════════════════════════════════════
   *  BODY TYPE CLASSIFICATION
   * ═══════════════════════════════════════════════════════ */

  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @Get('body-type')
  @ApiOperation({ summary: 'Get body type classification for the current user' })
  @ApiResponse({
    status: 200,
    description: 'Body type classification (cached or freshly computed)',
  })
  async getBodyType(@Req() req: any) {
    return this.userService.getBodyType(req.user.id);
  }

  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @Post('body-type/recalculate')
  @ApiOperation({ summary: 'Force recalculate body type from current measurements' })
  @ApiResponse({
    status: 201,
    description: 'Body type recalculated from active measurement set',
  })
  async recalculateBodyType(@Req() req: any) {
    return this.userService.recalculateBodyType(req.user.id);
  }
}
