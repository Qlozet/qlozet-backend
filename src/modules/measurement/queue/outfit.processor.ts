import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import { MeasurementService } from '../measurement.service';
import { JobStatusService } from '../job-status.service';
import { OutfitJobData } from './outfit-job.interface';
import { JobState } from 'src/common/schemas/job-status.schema';
import { Logger } from '@nestjs/common';
import { TokenService } from '../../wallets/token.service';
import { FabricVisionService } from '../fabric-vision.service';
import { ScanFileStore } from '../scan-file.store';

// Only these job types pre-charge tokens in the controller (spend() before
// queuing), so only these are refunded on failure. auto-mask / video-pipeline /
// run-prediction only balance-CHECK (no pre-deduction), so refunding them would
// credit tokens that were never charged.
const REFUND_KEY_BY_TYPE: Record<string, 'edit' | 'outfit' | 'analyze'> = {
  editGarment: 'edit',
  generateOutfit: 'outfit',
  analyzeReference: 'analyze',
};

@Processor('outfit-generation')
export class OutfitProcessor extends WorkerHost {
  private readonly logger = new Logger(OutfitProcessor.name);

  /**
   * Jobs this server is working on now. The queue starts a job again when it
   * loses track of it (a lost lock: the machine suspended, Redis dropped),
   * even though the first run is still going here.
   */
  private readonly running = new Set<string>();

  constructor(
    private measurement: MeasurementService,
    private jobStatusService: JobStatusService,
    private tokenService: TokenService,
    private fabricVision: FabricVisionService,
    private scanFiles: ScanFileStore,
  ) {
    super();
  }

  async process(job: Job<OutfitJobData, any, string>): Promise<any> {
    const jobId = String(job.id);

    // A second start of the same job must not run it again: that double-calls
    // the model, flips the app's answer from failed back to running, and its
    // failure would refund the tokens a second time. If the first run is still
    // going here it records the outcome; if a run already finished, keep that.
    // (A job cut off by a restart has neither, so it runs again as it should.)
    if (this.running.has(jobId)) {
      this.logger.warn(`Job ${jobId} started again while still running; leaving it to the first run`);
      return null;
    }
    // A lookup that fails must not stop the job: treat it as a first run.
    const earlier: any = await Promise.resolve()
      .then(() => this.jobStatusService.findByJobId(jobId))
      .catch(() => null);
    if (earlier?.status === JobState.COMPLETED || earlier?.status === JobState.FAILED) {
      this.logger.warn(`Job ${jobId} started again after it ${earlier.status}; keeping that outcome`);
      return earlier.result ?? null;
    }

    this.running.add(jobId);
    try {
      return await this.run(job, jobId);
    } finally {
      this.running.delete(jobId);
    }
  }

  private async run(job: Job<OutfitJobData, any, string>, jobId: string): Promise<any> {
    this.logger.log(`Processing job ${jobId} (type: ${job.data.type})`);

    await this.jobStatusService.updateStatus(jobId, JobState.RUNNING);

    try {
      let result: any;

      switch (job.data.type) {
        case 'runPrediction': {
          // runPrediction returns result.data[0] which is the raw prediction data
          const prediction = await this.measurement.runPrediction(job.data);
          // prediction is already the inner data (array of [name, cm, inch])
          const dataArray = Array.isArray(prediction?.data)
            ? prediction.data
            : Array.isArray(prediction)
              ? prediction
              : [];

          if (dataArray.length === 0) {
            this.logger.warn(
              `runPrediction returned unexpected shape: ${JSON.stringify(prediction)?.slice(0, 200)}`,
            );
          }

          result = Object.fromEntries(
            dataArray.map(([name, cm, inch]) => [name, { cm, inch }]),
          );
          break;
        }

        case 'editGarment':
          result = await this.measurement.editGarmentWithImageEditor(job.data);
          break;

        case 'generateOutfit':
          result = await this.measurement.generateOutfitImageFromConfig(
            job.data,
          );
          break;

        // Both scans resolve to { measurements, tailoring_meta, inputs } —
        // see scan-result.ts. Ready to save as-is.
        case 'videoPipeline':
          result = await this.measurement.videoPipeline(job.data);
          break;

        case 'autoMask':
          result = await this.measurement.autoMaskPredict(job.data);
          break;

        case 'silhouetteScan':
          result = await this.measurement.silhouettePredict(job.data);
          break;

        case 'avatar':
          result = await this.measurement.generateAvatar(job.data);
          break;

        case 'analyzeReference': {
          // The fabrics are read alongside the style analysis; it never
          // fails the job (null = no fabric suggestions).
          const fabricsRead = job.data.imageUrl
            ? this.fabricVision.matchPhoto(job.data.imageUrl).catch(() => null)
            : Promise.resolve(null);
          const analysis = await this.measurement.analyzeReferenceImage(job.data);
          // Also match metadata to platform styles
          const matchedStyles = await this.measurement.matchMetadataToStyles(
            analysis.metadata,
          );
          const photoFabrics = await fabricsRead;
          result = {
            ...analysis,
            matched_styles: matchedStyles,
            fabrics: photoFabrics?.fabrics ?? [],
            fabric_matches: photoFabrics?.matches ?? {},
            fabric_sets: photoFabrics?.sets ?? [],
          };
          break;
        }

        default: {
          throw new Error(`Unknown job type: ${(job.data as any).type}`);
        }
      }

      // Retry wrapper: Fly.io proxy may kill idle TCP connections during
      // long Gradio calls, causing the first MongoDB write to fail.
      await this.retryMongo(() =>
        this.jobStatusService.updateStatus(jobId, JobState.COMPLETED, result),
      );
      this.logger.log(`Job ${jobId} completed successfully`);

      return result;
    } catch (error) {
      this.logger.error(
        `Job ${jobId} failed: ${error?.message || error}`,
        error?.stack,
      );

      // Refund the tokens that were charged up-front for this generation, so a
      // failed job never costs the customer.
      // Admin jobs were never charged (`unbilled`), so nothing goes back.
      const refundKey = REFUND_KEY_BY_TYPE[job.data.type];
      if (refundKey && !(job.data as any).unbilled) {
        const business = (job.data as any).business;
        const customer = (job.data as any).customer;
        // Jobs record what they were charged; older jobs fall back to the
        // feature's current price.
        const charged = (job.data as any).charged_tokens;
        await this.tokenService
          .refund(
            refundKey,
            business,
            customer,
            typeof charged === 'number' ? charged : undefined,
          )
          .then((w) =>
            w
              ? this.logger.log(
                  `Refunded ${refundKey} tokens for failed job ${jobId} → balance=${w.tokens}`,
                )
              : undefined,
          )
          .catch((e) =>
            this.logger.error(
              `Token refund failed for job ${jobId}: ${e.message}`,
            ),
          );
      }

      await this.retryMongo(() =>
        this.jobStatusService.updateStatus(
          jobId,
          JobState.FAILED,
          null,
          error?.message || 'Unknown error',
        ),
      ).catch((e) =>
        this.logger.error(
          `Failed to update job status to FAILED: ${e.message}`,
        ),
      );

      throw error;
    } finally {
      // Scan silhouettes were only ever held in memory; drop them the
      // moment the job is over, pass or fail.
      const d: any = job.data;
      this.scanFiles.release([d.front_token, d.side_token]);
    }
  }

  /**
   * Retry a MongoDB operation up to 3 times with a short delay.
   * Handles stale connections from Fly.io proxy killing idle sockets.
   */
  private async retryMongo<T>(
    fn: () => Promise<T>,
    retries = 3,
    delayMs = 2000,
  ): Promise<T> {
    for (let i = 0; i < retries; i++) {
      try {
        return await fn();
      } catch (err) {
        const isConnectionError =
          err?.message?.includes('buffering timed out') ||
          err?.message?.includes('connection') ||
          err?.message?.includes('topology');
        if (isConnectionError && i < retries - 1) {
          this.logger.warn(
            `MongoDB retry ${i + 1}/${retries}: ${err.message}`,
          );
          await new Promise((r) => setTimeout(r, delayMs));
          continue;
        }
        throw err;
      }
    }
    throw new Error('retryMongo exhausted');
  }
}
