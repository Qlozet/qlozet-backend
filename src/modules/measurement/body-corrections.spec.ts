import { correctPrediction } from './body-corrections';
import { applyBodyShape } from './body-shape';
import { toScanResult } from './scan-result';

const v2 = () => ({
  schema_version: 2,
  measurements: [
    { name: 'chest', value_cm: 98, tier: 'predicted', mae_cm: 2.9, method: 'LightGBM' },
    { name: 'arm-length', value_cm: 52.07, value_in: 20.5, tier: 'predicted', mae_cm: 0.986, method: 'LightGBM' },
    { name: 'shoulder-breadth', value_cm: 40, tier: 'predicted', mae_cm: 0.66, method: 'LightGBM' },
    { name: 'thigh', value_cm: 60, tier: 'predicted', mae_cm: 1.8, method: 'LightGBM' },
    { name: 'leg-length', value_cm: 80, tier: 'predicted', mae_cm: 1.55, method: 'LightGBM' },
    { name: 'sleeve_length', value_cm: 81, tier: 'estimated', mae_cm: 1.3, method: 'ANSUR II fit' },
    { name: 'shoulder_width', value_cm: 43.5, tier: 'rough', mae_cm: null, method: 'breadth + 3.5' },
    { name: 'mid_thigh', value_cm: 51, tier: 'estimated', mae_cm: null, method: '0.85 x thigh' },
    { name: 'inseam', value_cm: 73, tier: 'estimated', mae_cm: null, method: 'leg - ankle' },
    { name: 'outseam', value_cm: 100, tier: 'estimated', mae_cm: null, method: 'silhouette' },
  ],
  by_name: { 'arm-length': { value_cm: 52.07, mae_cm: 0.986, method: 'LightGBM' } },
  cm: { chest: 98, 'arm-length': 52.07, thigh: 60 },
  in: { chest: 38.58, 'arm-length': 20.5, thigh: 23.62 },
  inputs: { gender: 'male' },
});
const byName = (p: any) => Object.fromEntries(p.measurements.map((m: any) => [m.name, m.value_cm]));

describe('correctPrediction', () => {
  it('corrects the short parts and everything worked out from them', () => {
    const out: any = correctPrediction(v2());
    expect(byName(out)).toEqual({
      chest: 98,
      'arm-length': 60.9, // x 1.17
      'shoulder-breadth': 44, // x 1.1
      thigh: 65.4, // x 1.09
      'leg-length': 84, // x 1.05
      sleeve_length: 90.5, // + 0.755 x 8.85 + 0.7 x 4
      shoulder_width: 47.5,
      mid_thigh: 55.6, // + 0.85 x 5.4
      inseam: 77,
      outseam: 100,
    });
    expect(out.measurements[1]).toMatchObject({ value_in: 23.98, mae_cm: null, method: 'LightGBM+corrected' });
    expect(out.measurements[0]).toEqual(v2().measurements[0]);
  });

  it('keeps every copy of the numbers in step', () => {
    const out: any = correctPrediction(v2());
    expect(out.by_name['arm-length'].value_cm).toBe(60.9);
    expect(out.cm).toEqual({ chest: 98, 'arm-length': 60.9, thigh: 65.4 });
    expect(out.in).toEqual({ chest: 38.58, 'arm-length': 23.98, thigh: 25.75 });
    expect(out.inputs.gender).toBe('male');
    expect(out.inputs.corrections.thigh).toEqual({ scale: 1.09, predicted_cm: 60 });
  });

  it('is applied once, and never changes the payload it was given', () => {
    const input = v2();
    const once = correctPrediction(input);
    expect(input).toEqual(v2());
    expect(correctPrediction(once)).toBe(once);
  });

  it('survives the body-shape nudge that follows it', () => {
    const out: any = applyBodyShape(correctPrediction(v2()), { shoulders: 'broad' });
    expect(byName(out)).toMatchObject({ 'arm-length': 60.9, 'shoulder-breadth': 46 });
    expect(out.inputs.corrections.arm_length.scale).toBe(1.17);
  });

  it('corrects the older file and the bare table', () => {
    const v1 = toScanResult(
      correctPrediction({ cm: { 'arm-length': 50 }, derived: [{ name: 'sleeve_length', value_cm: 80 }] }),
    );
    expect(v1.measurements).toEqual({ arm_length: 58.5, sleeve_length: 86.4 });
    const table = toScanResult(
      correctPrediction({
        headers: ['Measurement', 'cm', 'in'],
        data: [
          ['Chest circumference', 92, 36.22],
          ['Arm length (shoulder to wrist)', '50', 19.69],
          ['Shoulder breadth', 40, 15.75],
          ['Thigh circumference', 60, 23.62],
          ['Leg length (crotch to floor)', 80, 31.5],
        ],
      }),
    );
    expect(table.measurements).toEqual({ chest: 92, arm_length: 58.5, shoulder_breadth: 44, thigh: 65.4, leg_length: 84 });
  });

  it('leaves a payload with none of these parts alone', () => {
    const p = { cm: { chest: 98 } };
    expect(correctPrediction(p)).toBe(p);
    expect(correctPrediction(null)).toBeNull();
  });
});
