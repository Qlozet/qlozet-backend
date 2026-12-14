import {
  BACK_VIEW_NOT_DRAWN_MESSAGE,
  MeasurementService,
} from './measurement.service';
import { stubLogger } from '../../test-utils/memory-mongo';

jest.mock('@gradio/client', () => ({ Client: {}, handle_file: jest.fn() }));

describe('a back view the editor could not draw', () => {
  const service = (data: unknown[]) => {
    const s: any = Object.create(MeasurementService.prototype);
    const uploadBase64 = jest.fn().mockResolvedValue({ fileUrl: 'x' });
    Object.assign(s, {
      logger: stubLogger,
      safePredict: jest.fn().mockResolvedValue({ data }),
      cloudinary: { uploadBase64 },
    });
    return { s, uploadBase64 };
  };
  const payload = { base_image_url: 'https://x/front.png', view: 'back' } as any;

  beforeAll(() => jest.spyOn(console, 'error').mockImplementation(() => undefined));

  it('fails the job with a plain reason, and uploads nothing', async () => {
    const { s, uploadBase64 } = service([
      null,
      'BACK_VIEW_NOT_DRAWN: the model kept drawing the front.',
      '',
    ]);
    await expect(s.editGarmentWithImageEditor(payload)).rejects.toThrow(
      BACK_VIEW_NOT_DRAWN_MESSAGE,
    );
    expect(uploadBase64).not.toHaveBeenCalled();
  });

  it('keeps a back view that was drawn', async () => {
    const { s } = service(['img', 'Back view made.', 'abc']);
    await expect(s.editGarmentWithImageEditor(payload)).resolves.toEqual({ fileUrl: 'x' });
  });
});
