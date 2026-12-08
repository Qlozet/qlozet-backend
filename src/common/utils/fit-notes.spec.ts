import {
  fitNoteText,
  fitNotesForTailor,
  mergeFitNotes,
  readFitNotes,
} from './fit-notes';
import { measurementSnapshot } from './measurement-snapshot';

describe('fit notes', () => {
  const at = new Date('2026-12-01T10:00:00Z');

  it('reads as a plain sentence', () => {
    expect(fitNoteText({ area: 'sleeve_length', problem: 'long' })).toBe('Sleeves came out long');
    expect(fitNoteText({ area: 'waist', problem: 'tight' })).toBe('Waist was tight');
    expect(fitNoteText({ area: 'hip', problem: 'loose' })).toBe('Hips were loose');
  });

  it('keeps one note per area, the latest answer winning', () => {
    const first = mergeFitNotes([], [{ area: 'waist', problem: 'tight' }], {
      garment: 'trousers',
      order_reference: 'A1',
      at,
    });
    const next = mergeFitNotes(
      first,
      [
        { area: 'waist', problem: 'loose' },
        { area: 'sleeve_length', problem: 'short' },
      ],
      { garment: 'kaftan', order_reference: 'B2', at },
    );
    expect(next.map((n) => [n.area, n.problem, n.order_reference])).toEqual([
      ['waist', 'loose', 'B2'],
      ['sleeve_length', 'short', 'B2'],
    ]);
  });

  it('leaves areas the customer did not mention alone', () => {
    const first = mergeFitNotes([], [{ area: 'chest', problem: 'tight' }], { at });
    const next = mergeFitNotes(first, [{ area: 'neck', problem: 'loose' }], { at });
    expect(next.map((n) => n.area)).toEqual(['neck', 'chest']);
  });

  it('drops stored notes that no longer make sense', () => {
    expect(
      readFitNotes([
        { area: 'waist', problem: 'long' },
        { area: 'elbow', problem: 'tight' },
        null,
        { area: 'chest', problem: 'tight' },
      ]).map((n) => n.area),
    ).toEqual(['chest']);
    expect(readFitNotes(undefined)).toEqual([]);
  });

  it('gives the tailor each note with its sentence', () => {
    const notes = mergeFitNotes([], [{ area: 'trouser_length', problem: 'long' }], { at });
    expect(fitNotesForTailor(notes)[0].text).toBe('Trousers came out long');
  });

  it('travels with the measurement snapshot', () => {
    const set = {
      name: 'Me',
      measurements: { waist: 80 },
      fit_notes: [{ area: 'waist', problem: 'tight', created_at: at }],
    };
    expect(measurementSnapshot({}, set)?.fit_notes).toEqual([
      expect.objectContaining({ area: 'waist', problem: 'tight' }),
    ]);
    expect(measurementSnapshot({}, { name: 'Old', measurements: {} })?.fit_notes).toEqual([]);
  });
});
