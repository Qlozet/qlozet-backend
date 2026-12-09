jest.mock('openai', () => jest.fn());
import { styleImageQuality } from './style-library.service';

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
