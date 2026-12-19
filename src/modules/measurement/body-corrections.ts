/**
 * Corrections on every prediction (scan, photos, quick estimate) for the body
 * parts the model reads short.
 *
 * The model learned from BodyM, which taped some parts between different
 * points than the ones we tell customers and tailors. Against ANSUR II (same
 * points as ours), for people of the same height and weight, BodyM is:
 *
 *   arm       51.2 / 47.2 cm (men / women) where ANSUR has 59.6 / 54.5
 *   shoulder  37.5 / 33.2                                  41.3 / 36.5
 *   thigh     54.0 / 53.5                                  60.1 / 60.6
 *   leg       80.3 / 75.3                                  85.3 / 78.6
 *
 * One man's tape, 2026-12-19 (scan -> tape, inches): arm 20.5 -> 25, shoulder
 * 15.6 -> 17.6, thigh 24.2 -> 26, leg 31.8 -> 36 (leg not measured well).
 * Arm, shoulder and leg follow the survey. The thigh is held below the
 * survey's 11-13%: soldiers carry more leg muscle, and the full step would
 * have overshot the tape. Scales, not fixed steps, because the gaps grow with
 * size. Refine them as tailors' corrections come in (measurement_corrections).
 *
 * Rows the Space works out from these parts (sleeve, shoulder seam, across
 * back, mid and lower thigh, inseam) move by the same rules it uses.
 *
 * Remove a part here if the Space is retrained on better labels for it;
 * `inputs.corrections` marks a payload that has already been corrected.
 */
import { derivedDeltas } from './body-shape';

export const PART_SCALES: Record<string, number> = {
  arm_length: 1.17,
  shoulder_breadth: 1.1,
  thigh: 1.09,
  leg_length: 1.05,
};

/** The Space's table labels that don't reduce to our key on their own. */
const LABEL_KEYS: [string, string][] = [
  ['arm_length', 'arm_length'],
  ['sleeve_length', 'sleeve_length'],
  ['leg_length', 'leg_length'],
  ['thigh_circumference', 'thigh'],
  ['mid_thigh', 'mid_thigh'],
  ['lower_thigh', 'lower_thigh'],
  ['inside_leg_length', 'inseam'],
  ['across_back', 'across_back'],
];

const CM_PER_INCH = 2.54;
const r1 = (n: number) => Math.round(n * 10) / 10;
const r2 = (n: number) => Math.round(n * 100) / 100;
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Our key for a payload name ("arm-length") or a table label ("Thigh circumference"). */
const keyOf = (name: unknown): string => {
  const k = (typeof name === 'string' ? name : '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  return LABEL_KEYS.find(([start]) => k.startsWith(start))?.[1] ?? k;
};

/** The cm column of the DataFrame fallback (as scan-result.ts reads it). */
const cmColumn = (p: Record<string, any>) =>
  Math.max(1, (Array.isArray(p.headers) ? p.headers : []).findIndex((h: any) => /cm|centimet/i.test(String(h))));

/** The scaled parts as the model predicted them, wherever the payload holds them. */
function predictedParts(p: Record<string, any>): Record<string, number> {
  const found: Record<string, number> = {};
  const see = (name: unknown, value: unknown) => {
    const key = keyOf(name);
    if (key in PART_SCALES && !(key in found) && isNum(value)) found[key] = value;
  };
  for (const rows of [p.measurements, p.derived]) {
    if (Array.isArray(rows)) rows.forEach((m: any) => see(m?.name, m?.value_cm));
  }
  if (isObj(p.cm)) Object.entries(p.cm).forEach(([k, v]) => see(k, v));
  if (Array.isArray(p.data)) {
    const col = cmColumn(p);
    p.data.forEach((r: any) => Array.isArray(r) && see(r[0], Number(r[col])));
  }
  return found;
}

/** A new payload with the short parts corrected; the same object when it has none of them. */
export function correctPrediction<T>(prediction: T): T {
  if (!isObj(prediction) || prediction.inputs?.corrections) return prediction;
  const predicted = predictedParts(prediction);
  if (!Object.keys(predicted).length) return prediction;

  const base: Record<string, number> = {};
  for (const [part, cm] of Object.entries(predicted)) base[part] = cm * (PART_SCALES[part] - 1);
  const deltas: Record<string, number> = { ...derivedDeltas(base), ...base };

  const moved = (name: unknown, value: unknown): number | null => {
    const d = deltas[keyOf(name)];
    return d !== undefined && isNum(value) ? r1(value + d) : null;
  };
  // The stated error was measured against the short labels, so it no longer holds.
  const row = (name: unknown, m: any) => {
    const value = moved(name, m?.value_cm);
    if (value === null) return m;
    return {
      ...m,
      value_cm: value,
      ...(isNum(m.value_in) ? { value_in: r2(value / CM_PER_INCH) } : {}),
      mae_cm: null,
      method: `${m.method ?? 'model'}+corrected`,
    };
  };

  const out: Record<string, any> = { ...prediction };
  if (Array.isArray(out.measurements)) out.measurements = out.measurements.map((m: any) => row(m?.name, m));
  if (Array.isArray(out.derived)) out.derived = out.derived.map((m: any) => row(m?.name, m));
  if (isObj(out.by_name)) {
    out.by_name = Object.fromEntries(Object.entries(out.by_name).map(([k, v]) => [k, row(k, v)]));
  }
  for (const [map, per] of [['cm', 1], ['in', CM_PER_INCH]] as const) {
    if (!isObj(out[map])) continue;
    out[map] = Object.fromEntries(
      Object.entries(out[map]).map(([k, v]) => {
        const cm = isNum(v) ? moved(k, v * per) : null;
        return [k, cm === null ? v : r2(cm / per)];
      }),
    );
  }
  if (Array.isArray(out.data)) {
    const cmCol = cmColumn(out);
    const inCol = (Array.isArray(out.headers) ? out.headers : []).findIndex((h: any) => /\bin\b|inch/i.test(String(h)));
    out.data = out.data.map((r: any) => {
      const cm = Array.isArray(r) ? moved(r[0], Number(r[cmCol])) : null;
      if (cm === null) return r;
      const next = [...r];
      next[cmCol] = cm;
      if (inCol > 0 && inCol !== cmCol) next[inCol] = r2(cm / CM_PER_INCH);
      return next;
    });
  }
  out.inputs = {
    ...(isObj(out.inputs) ? out.inputs : {}),
    corrections: Object.fromEntries(
      Object.entries(predicted).map(([part, cm]) => [part, { scale: PART_SCALES[part], predicted_cm: r1(cm) }]),
    ),
  };
  return out as T;
}
