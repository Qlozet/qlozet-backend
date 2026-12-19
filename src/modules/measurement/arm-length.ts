/**
 * Arm length correction on every prediction (scan, photos, quick estimate).
 *
 * The model learned arm length from BodyM, whose arms are far shorter than
 * shoulder bone to wrist bone, the points we tell customers and tailors:
 * 51.2 cm for men of 177 cm and 47.2 cm for women of 164 cm, where ANSUR II
 * (acromion to wrist) has 59.3 and 54.4 at the same heights. As a share of
 * height that is 0.289 against 0.338 and 0.287 against 0.334: about 17% short
 * for both. Checked 2026-12-19 against a tape: 20.5 in predicted, about 25 in
 * measured.
 *
 * The sleeve (centre back neck to wrist) is worked out on the Space from the
 * short arm, so it moves by the same rule applied to the arm's change.
 *
 * Remove this if the Space is ever retrained on arms measured to the bone;
 * until then `inputs.arm_correction` marks a payload that has had it.
 */
import { derivedDeltas } from './body-shape';

export const ARM_SCALE = 1.17;

const CM_PER_INCH = 2.54;
const r1 = (n: number) => Math.round(n * 10) / 10;
const r2 = (n: number) => Math.round(n * 100) / 100;
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Our key for a payload name or a table label ("Arm length (shoulder to wrist)"). */
const keyOf = (name: unknown): string => {
  const k = (typeof name === 'string' ? name : '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (k.startsWith('arm_length')) return 'arm_length';
  if (k.startsWith('sleeve_length')) return 'sleeve_length';
  return k;
};

/** The arm length as the model predicted it, wherever the payload holds it. */
function predictedArm(p: Record<string, any>): number | null {
  for (const rows of [p.measurements, p.derived]) {
    if (!Array.isArray(rows)) continue;
    const row = rows.find((m: any) => keyOf(m?.name) === 'arm_length');
    if (isNum(row?.value_cm)) return row.value_cm;
  }
  if (isObj(p.cm)) {
    for (const [k, v] of Object.entries(p.cm)) if (keyOf(k) === 'arm_length' && isNum(v)) return v;
  }
  if (Array.isArray(p.data)) {
    const row = p.data.find((r: any) => Array.isArray(r) && keyOf(r[0]) === 'arm_length');
    const v = Number(row?.[cmColumn(p)]);
    if (isNum(v)) return v;
  }
  return null;
}

/** The cm column of the DataFrame fallback (as scan-result.ts reads it). */
const cmColumn = (p: Record<string, any>) =>
  Math.max(1, (Array.isArray(p.headers) ? p.headers : []).findIndex((h: any) => /cm|centimet/i.test(String(h))));

/** A new payload with the arm and sleeve corrected; the same object when there is no arm in it. */
export function correctArmLength<T>(prediction: T): T {
  if (!isObj(prediction) || prediction.inputs?.arm_correction) return prediction;
  const arm = predictedArm(prediction);
  if (arm === null) return prediction;

  const deltaArm = arm * (ARM_SCALE - 1);
  const deltas: Record<string, number> = {
    arm_length: deltaArm,
    sleeve_length: derivedDeltas({ arm_length: deltaArm }).sleeve_length ?? 0,
  };
  const moved = (name: unknown, value: unknown): number | null => {
    const d = deltas[keyOf(name)];
    return d !== undefined && isNum(value) ? r1(value + d) : null;
  };
  // The stated error was measured against the short arms, so it no longer holds.
  const row = (name: unknown, m: any) => {
    const value = moved(name, m?.value_cm);
    if (value === null) return m;
    return {
      ...m,
      value_cm: value,
      ...(isNum(m.value_in) ? { value_in: r2(value / CM_PER_INCH) } : {}),
      mae_cm: null,
      method: `${m.method ?? 'model'}+arm`,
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
    arm_correction: { scale: ARM_SCALE, predicted_cm: r1(arm) },
  };
  return out as T;
}
