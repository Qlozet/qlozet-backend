jest.mock('@gradio/client', () => ({ Client: {}, handle_file: jest.fn() }));
import { JobState } from 'src/common/schemas/job-status.schema';
import { OutfitProcessor } from './outfit.processor';

describe('OutfitProcessor: a job the queue starts twice', () => {
  const make = (earlier: any = { status: JobState.QUEUED }) => {
    let finish!: (v: any) => void;
    let fail!: (e: any) => void;
    const measurement = {
      editGarmentWithImageEditor: jest.fn(
        () => new Promise((res, rej) => ((finish = res), (fail = rej))),
      ),
    };
    const jobStatus = {
      findByJobId: jest.fn().mockResolvedValue(earlier),
      updateStatus: jest.fn().mockResolvedValue(undefined),
    };
    const tokens = { refund: jest.fn().mockResolvedValue({ tokens: 5 }) };
    const scanFiles = { release: jest.fn() };
    const p = new OutfitProcessor(
      measurement as any,
      jobStatus as any,
      tokens as any,
      {} as any,
      scanFiles as any,
    );
    const job: any = { id: 'j1', data: { type: 'editGarment', customer: 'c1' } };
    return { p, job, measurement, jobStatus, tokens, finish: (v: any) => finish(v), fail: (e: any) => fail(e) };
  };

  it('runs a fresh job', async () => {
    const t = make();
    const run = t.p.process(t.job);
    await new Promise((r) => setImmediate(r));
    t.finish({ url: 'x' });
    await expect(run).resolves.toEqual({ url: 'x' });
    expect(t.measurement.editGarmentWithImageEditor).toHaveBeenCalledTimes(1);
  });

  it('leaves a job still running here to its first run: one call, one refund', async () => {
    const t = make();
    const first = t.p.process(t.job);
    await new Promise((r) => setImmediate(r));
    await expect(t.p.process(t.job)).resolves.toBeNull();
    t.fail(new Error('The image editor took too long. Please try again.'));
    await expect(first).rejects.toThrow('took too long');
    expect(t.measurement.editGarmentWithImageEditor).toHaveBeenCalledTimes(1);
    expect(t.tokens.refund).toHaveBeenCalledTimes(1);
  });

  it('keeps the outcome of a run that already finished', async () => {
    const failed = make({ status: JobState.FAILED });
    await expect(failed.p.process(failed.job)).resolves.toBeNull();
    expect(failed.measurement.editGarmentWithImageEditor).not.toHaveBeenCalled();
    expect(failed.tokens.refund).not.toHaveBeenCalled();
    expect(failed.jobStatus.updateStatus).not.toHaveBeenCalled();

    const done = make({ status: JobState.COMPLETED, result: { url: 'y' } });
    await expect(done.p.process(done.job)).resolves.toEqual({ url: 'y' });
    expect(done.measurement.editGarmentWithImageEditor).not.toHaveBeenCalled();
  });
});
