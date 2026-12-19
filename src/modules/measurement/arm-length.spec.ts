import { correctArmLength } from './arm-length';
import { applyBodyShape } from './body-shape';
import { toScanResult } from './scan-result';

const v2 = () => ({
  schema_version: 2,
  measurements: [
    { name: 'chest', value_cm: 98, tier: 'predicted', mae_cm: 2.9, method: 'LightGBM' },
    { name: 'arm-length', value_cm: 52.07, value_in: 20.5, tier: 'predicted', mae_cm: 0.986, method: 'LightGBM' },
    { name: 'sleeve_length', value_cm: 81, tier: 'estimated', mae_cm: 1.3, method: 'ANSUR II fit' },
  ],
  by_name: { 'arm-length': { value_cm: 52.07, mae_cm: 0.986, method: 'LightGBM' } },
  cm: { chest: 98, 'arm-length': 52.07 },
  in: { chest: 38.58, 'arm-length': 20.5 },
  inputs: { gender: 'male' },
});

describe('correctArmLength', () => {
  it('lengthens the arm everywhere it appears, and the sleeve with it', () => {
    const out: any = correctArmLength(v2());
    const [chest, arm, sleeve] = out.measurements;
    expect(chest).toEqual(v2().measurements[0]);
    expect(arm).toMatchObject({ value_cm: 60.9, value_in: 23.98, mae_cm: null, method: 'LightGBM+arm' });
    expect(sleeve).toMatchObject({ value_cm: 87.7, mae_cm: null });
    expect(out.by_name['arm-length'].value_cm).toBe(60.9);
    expect(out.cm).toEqual({ chest: 98, 'arm-length': 60.9 });
    expect(out.in).toEqual({ chest: 38.58, 'arm-length': 23.98 });
    expect(out.inputs).toEqual({ gender: 'male', arm_correction: { scale: 1.17, predicted_cm: 52.1 } });
  });

  it('is applied once, and never changes the payload it was given', () => {
    const input = v2();
    const once = correctArmLength(input);
    expect(input).toEqual(v2());
    expect(correctArmLength(once)).toBe(once);
  });

  it('survives the body-shape nudge that follows it', () => {
    const out: any = applyBodyShape(correctArmLength(v2()), { shoulders: 'broad' });
    expect(out.measurements[1].value_cm).toBe(60.9);
    expect(out.measurements[2].value_cm).toBe(89.1); // 87.7 + 0.7 x 2
    expect(out.inputs.arm_correction.scale).toBe(1.17);
  });

  it('corrects the older file and the bare table', () => {
    const v1 = toScanResult(correctArmLength({ cm: { 'arm-length': 50 }, derived: [{ name: 'sleeve_length', value_cm: 80 }] }));
    expect(v1.measurements).toEqual({ arm_length: 58.5, sleeve_length: 86.4 });
    const table = toScanResult(
      correctArmLength({
        headers: ['Measurement', 'cm', 'in'],
        data: [['Chest circumference', 92, 36.22], ['Arm length (shoulder to wrist)', '50', 19.69]],
      }),
    );
    expect(table.measurements).toEqual({ chest: 92, arm_length: 58.5 });
  });

  it('leaves a payload with no arm alone', () => {
    const p = { cm: { chest: 98 } };
    expect(correctArmLength(p)).toBe(p);
    expect(correctArmLength(null)).toBeNull();
  });
});
