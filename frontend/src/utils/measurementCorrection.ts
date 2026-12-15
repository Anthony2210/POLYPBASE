import type { MeasurementCorrectionHandle } from '../types';

type PrefillSetter = (value: MeasurementCorrectionHandle | null) => void;
type BoxOpener = (
  boxId: number,
  boxCode: string,
  onFailure: () => void,
) => void;

export function openMeasurementCorrection(
  measurement: MeasurementCorrectionHandle,
  setPrefill: PrefillSetter,
  openBox: BoxOpener,
) {
  setPrefill(measurement);
  openBox(measurement.box_id, measurement.box_code, () => setPrefill(null));
}
