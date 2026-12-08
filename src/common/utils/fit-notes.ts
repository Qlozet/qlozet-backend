/**
 * Fit notes: what the customer told us about how earlier pieces fit, kept on
 * the measurement set and shown to every tailor who sews to that set.
 *
 * They come from the fit check-in (orders/fit-feedback.ts) and only when the
 * customer agrees to keep them. They describe the GARMENT ("sleeves came out
 * long"), never the body, so the measurement numbers are left alone and the
 * correction log stays about bodies. One note per area: a later order's
 * answer replaces the earlier one. Pure.
 */
import {
  FIT_AREAS,
  LENGTH_AREAS,
  problemsFor,
  type FitArea,
  type FitIssue,
  type FitProblem,
} from '../../modules/orders/fit-feedback';

export interface FitNote {
  area: FitArea;
  problem: FitProblem;
  /** The garment it was about (garment-measurements.ts), when known. */
  garment: string | null;
  /** The order it came from. */
  order_reference: string | null;
  created_at: Date;
}

const AREA_LABEL: Record<FitArea, string> = {
  neck: 'Neck',
  chest: 'Chest',
  waist: 'Waist',
  hip: 'Hips',
  shoulder: 'Shoulders',
  arm: 'Arms',
  thigh: 'Thighs',
  sleeve_length: 'Sleeves',
  top_length: 'Top',
  trouser_length: 'Trousers',
  dress_length: 'Dress',
};

const PLURAL = new Set<FitArea>(['hip', 'shoulder', 'arm', 'thigh']);

/** "Sleeves came out long", "Waist was tight". */
export function fitNoteText(note: Pick<FitNote, 'area' | 'problem'>): string {
  const label = AREA_LABEL[note.area] ?? note.area;
  if ((LENGTH_AREAS as readonly string[]).includes(note.area)) {
    return `${label} came out ${note.problem}`;
  }
  return `${label} ${PLURAL.has(note.area) ? 'were' : 'was'} ${note.problem}`;
}

/** A stored note, checked: unknown areas or problems are dropped. */
function validNote(raw: any): FitNote | null {
  const area = String(raw?.area ?? '');
  const problem = String(raw?.problem ?? '') as FitProblem;
  if (!(FIT_AREAS as readonly string[]).includes(area)) return null;
  if (!problemsFor(area).includes(problem)) return null;
  return {
    area: area as FitArea,
    problem,
    garment: raw?.garment ?? null,
    order_reference: raw?.order_reference ?? null,
    created_at: raw?.created_at ? new Date(raw.created_at) : new Date(0),
  };
}

/** The notes on a set, clean and in body order (neck down, then lengths). */
export function readFitNotes(raw: unknown): FitNote[] {
  if (!Array.isArray(raw)) return [];
  const notes = raw.map(validNote).filter((n): n is FitNote => !!n);
  const order = FIT_AREAS as readonly string[];
  return notes.sort((a, b) => order.indexOf(a.area) - order.indexOf(b.area));
}

/**
 * The set's notes after a fit check-in: each issue replaces any earlier note
 * for the same area. Areas the customer didn't mention keep their notes.
 */
export function mergeFitNotes(
  existing: unknown,
  issues: FitIssue[],
  from: { garment?: string | null; order_reference?: string | null; at?: Date },
): FitNote[] {
  const byArea = new Map(readFitNotes(existing).map((n) => [n.area, n]));
  for (const issue of issues) {
    byArea.set(issue.area, {
      area: issue.area,
      problem: issue.problem,
      garment: from.garment ?? null,
      order_reference: from.order_reference ?? null,
      created_at: from.at ?? new Date(),
    });
  }
  return readFitNotes([...byArea.values()]);
}

/** The notes as the tailor sees them: each with its sentence. */
export function fitNotesForTailor(raw: unknown) {
  return readFitNotes(raw).map((n) => ({ ...n, text: fitNoteText(n) }));
}
