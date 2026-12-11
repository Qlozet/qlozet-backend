jest.mock('openai', () => jest.fn());
import { styleImageQuality, styleSketchQuality, StyleLibraryService } from './style-library.service';

describe('styleImageQuality (STYLE_IMAGE_QUALITY)', () => {
  it('passes the known qualities through, any case', () => {
    expect(styleImageQuality('low')).toBe('low');
    expect(styleImageQuality(' HIGH ')).toBe('high');
    expect(styleImageQuality('auto')).toBe('auto');
  });

  it('is medium when unset or mistyped', () => {
    expect(styleImageQuality(undefined)).toBe('medium');
    expect(styleImageQuality('')).toBe('medium');
    expect(styleImageQuality('hgih')).toBe('medium');
  });
});

describe('styleSketchQuality (admin setting, then STYLE_IMAGE_QUALITY)', () => {
  it("uses the admin's low or medium over the server's", () => {
    expect(styleSketchQuality('low', 'medium')).toBe('low');
    expect(styleSketchQuality('medium', 'low')).toBe('medium');
  });

  it("falls back to the server's when unset or not low/medium", () => {
    expect(styleSketchQuality(null, 'low')).toBe('low');
    expect(styleSketchQuality(undefined, undefined)).toBe('medium');
    // 'high' is not an admin choice: it costs more than a sketch sells for.
    expect(styleSketchQuality('high', 'low')).toBe('low');
  });
});

describe('StyleLibraryService.sketchQuality', () => {
  const env = process.env.STYLE_IMAGE_QUALITY;
  afterEach(() => {
    process.env.STYLE_IMAGE_QUALITY = env;
  });
  const build = (findOne: () => unknown) =>
    new StyleLibraryService(
      {} as any,
      {} as any,
      {} as any,
      { get: () => undefined } as any,
      { findOne } as any,
    );
  const doc = (v: unknown) => () => ({ lean: () => ({ exec: () => Promise.resolve(v) }) });

  it('reads the setting saved in the console', async () => {
    process.env.STYLE_IMAGE_QUALITY = 'medium';
    expect(await build(doc({ style_sketch_quality: 'low' })).sketchQuality()).toBe('low');
  });

  it("uses the server's when nothing is saved, or the read fails", async () => {
    process.env.STYLE_IMAGE_QUALITY = 'low';
    expect(await build(doc({ style_sketch_quality: null })).sketchQuality()).toBe('low');
    expect(await build(doc(null)).sketchQuality()).toBe('low');
    const failing = () => ({ lean: () => ({ exec: () => Promise.reject(new Error('db down')) }) });
    expect(await build(failing).sketchQuality()).toBe('low');
  });
});
