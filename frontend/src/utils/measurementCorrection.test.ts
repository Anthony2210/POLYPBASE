import { describe, expect, it, vi } from 'vitest';

import type { MeasurementCorrectionHandle } from '../types';
import { openMeasurementCorrection } from './measurementCorrection';

describe('openMeasurementCorrection', () => {
  it('clears its prefill when opening the box fails', () => {
    const measurement: MeasurementCorrectionHandle = {
      id: 12,
      box_id: 9,
      box_code: 'JRN-AAA-1.001',
    };
    let prefill: MeasurementCorrectionHandle | null = null;
    const setPrefill = vi.fn((value: MeasurementCorrectionHandle | null) => {
      prefill = value;
    });
    const openBox = vi.fn(
      (_boxId: number, _boxCode: string, onFailure: () => void) => {
        onFailure();
      },
    );

    openMeasurementCorrection(measurement, setPrefill, openBox);

    expect(prefill).toBeNull();
    expect(setPrefill).toHaveBeenNthCalledWith(1, measurement);
    expect(setPrefill).toHaveBeenNthCalledWith(2, null);
    expect(openBox).toHaveBeenCalledWith(
      measurement.box_id,
      measurement.box_code,
      expect.any(Function),
    );
  });
});
