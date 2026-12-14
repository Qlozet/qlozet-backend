import { Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { randomUUID } from 'crypto';
import { VideoPipelineSwaggerDto } from './dto/video-pipeline.dto';
import { SilhouetteScanJob } from './dto/silhouette-scan.dto';
import { AutoMaskSwaggerDto } from './dto/auto-mask-predict.dto';
import { GenerateOutfitRequestDto } from './dto/generate-outfit.dto';
import { JobStatusService } from './job-status.service';
import { EDIT_JOB_TYPE, OUTFIT_JOB_TYPE } from './generation-gate';
import { EditGarmentDto } from './dto/edit-image.dto';
import { RunPredictBodyDto } from './dto/run-predict.dto';

@Injectable()
export class OutfitQueueService {
  constructor(
    @InjectQueue('outfit-generation') private queue: Queue,
    private readonly jobService: JobStatusService,
  ) {}

  /** Queue outfit generation */
  /**
   * `unbilled`: an admin's job, never charged, so a failure refunds nothing.
   */
  async queueEditGarmentGeneration(
    payload: EditGarmentDto & {
      business?: string;
      customer?: string;
      unbilled?: boolean;
      /** Tokens taken up front; a failed job refunds exactly this. */
      charged_tokens?: number;
    },
  ) {
    const jobId = randomUUID();
    await this.queue.add(
      EDIT_JOB_TYPE,
      {
        ...payload,
        // After the spread: a body field named `type` must not pick the job.
        type: EDIT_JOB_TYPE,
      },
      {
        jobId,
      },
    );

    // Save job record; the type lets GenerationGate find a running one.
    await this.jobService.create(jobId, { ...payload, type: EDIT_JOB_TYPE });
    return {
      data: {
        jobId,
        status: 'queued',
      },
      message: 'Generation started. Use the jobId to check the status.',
    };
  }
  async queueRunPrediction(payload: RunPredictBodyDto) {
    const jobId = randomUUID();
    await this.queue.add(
      'runPrediction',
      {
        type: 'runPrediction',
        ...payload,
      },
      {
        jobId,
      },
    );

    // Save job record
    await this.jobService.create(jobId, payload);
    return {
      data: {
        jobId,
        status: 'queued',
      },
      message: 'Prediction started. Use the jobId to check the status.',
    };
  }
  async queueOutfitGeneration(
    payload: GenerateOutfitRequestDto & {
      business?: string;
      customer?: string;
      unbilled?: boolean;
      /** Tokens taken up front; a failed job refunds exactly this. */
      charged_tokens?: number;
    },
  ) {
    const jobId = randomUUID();
    await this.queue.add(
      OUTFIT_JOB_TYPE,
      {
        ...payload,
        type: OUTFIT_JOB_TYPE,
      },
      {
        jobId,
      },
    );

    // Save job record; the type lets GenerationGate find a running one.
    await this.jobService.create(jobId, { ...payload, type: OUTFIT_JOB_TYPE });
    return {
      data: {
        jobId,
        status: 'queued',
      },
      message: 'Generation started. Use the jobId to check the status.',
    };
  }

  /** Queue reference image analysis */
  async queueAnalyzeReference(payload: {
    imageUrl?: string;
    provider?: string;
    model?: string;
    business?: string;
    customer?: string;
    unbilled?: boolean;
  }) {
    const jobId = randomUUID();
    await this.queue.add(
      'analyzeReference',
      {
        type: 'analyzeReference',
        ...payload,
      },
      {
        jobId,
      },
    );

    await this.jobService.create(jobId, payload);
    return {
      data: {
        jobId,
        status: 'queued',
      },
      message: 'Analysis started. Use the jobId to check the status.',
    };
  }

  /** Queue video pipeline job */
  async queueVideoPipeline(payload: VideoPipelineSwaggerDto) {
    const jobId = randomUUID();
    await this.queue.add(
      'videoPipeline',
      { type: 'videoPipeline', ...payload },
      { jobId },
    );
    await this.jobService.create(jobId, payload);
    return {
      data: {
        job_id: jobId,
        status: 'queued',
      },
      message: 'Generation started. Use the jobId to check the status.',
    };
  }

  /** Queue a silhouette scan. The payload holds in-memory keys only. */
  async queueSilhouetteScan(payload: SilhouetteScanJob) {
    const jobId = randomUUID();
    await this.queue.add(
      'silhouetteScan',
      { type: 'silhouetteScan', ...payload },
      { jobId },
    );
    await this.jobService.create(jobId, payload);
    return {
      data: { job_id: jobId, status: 'queued' },
      message: 'Measuring. Use the job_id to check the status.',
    };
  }

  /** Queue auto mask */
  async queueAutoMask(payload: AutoMaskSwaggerDto) {
    const jobId = randomUUID();

    await this.queue.add(
      'autoMask',
      { type: 'autoMask', ...payload },
      { jobId },
    );
    await this.jobService.create(jobId, payload);
    return {
      data: {
        job_id: jobId,
        status: 'queued',
      },
      message: 'Generation started. Use the jobId to check the status.',
    };
  }

  /** Queue avatar job */
  async queueAvatar(payload: any) {
    const jobId = randomUUID();

    await this.queue.add('avatar', { type: 'avatar', ...payload }, { jobId });

    await this.jobService.create(jobId, payload);
    return {
      data: {
        job_id: jobId,
        status: 'queued',
      },
      message: 'Generation started. Use the jobId to check the status.',
    };
  }

}
