import { useCallback, useEffect, useRef, useState } from 'react';

import { ApiError, apiGet } from '../api/client';
import type { BoxItem } from '../types';
import { triggerHaptic } from '../utils/haptics';
import { getQrScanTarget, isForeignQrValue } from '../utils/qrScanner';

export type QrFoundBox = {
  id: number;
  code: string | null;
  species: string | null;
};

export type QrScanFeedback =
  | { kind: 'found'; box: QrFoundBox }
  | { kind: 'unknown' | 'foreign' | 'network' };

/** The same value is not resolved or announced again before this delay. */
export const QR_RESCAN_COOLDOWN_MS = 2500;
/** A warning stays this long after its code was last seen. */
export const QR_FEEDBACK_HOLD_MS = 4000;

const FOUND_HAPTIC = [10, 34, 12];

// A server answer (404 included) means the box is not readable here; only a
// missing or failed answer is a network problem.
function isNetworkFailure(error: unknown) {
  return (
    !(error instanceof ApiError) || error.status === 0 || error.status >= 500
  );
}

/**
 * Turns decoded values into one result per code. A box opens once; an
 * unknown, foreign or unverifiable code is announced once while it stays in
 * view and can be read again after a short cooldown.
 */
export function useQrScanResolution({
  boxes,
  onResolveBoxCode,
  onFound,
}: {
  boxes: BoxItem[];
  onResolveBoxCode: (code: string) => Promise<number | null>;
  onFound: (box: QrFoundBox) => void;
}) {
  const [feedback, setFeedback] = useState<QrScanFeedback | null>(null);
  const boxesRef = useRef(boxes);
  const resolveRef = useRef(onResolveBoxCode);
  const onFoundRef = useRef(onFound);
  boxesRef.current = boxes;
  resolveRef.current = onResolveBoxCode;
  onFoundRef.current = onFound;
  const isDoneRef = useRef(false);
  const isBusyRef = useRef(false);
  const cooldownRef = useRef(new Map<string, number>());
  const clearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const generationRef = useRef(0);

  const stopClearTimer = useCallback(() => {
    if (clearTimerRef.current != null) clearTimeout(clearTimerRef.current);
    clearTimerRef.current = null;
  }, []);

  const holdFeedback = useCallback(() => {
    stopClearTimer();
    clearTimerRef.current = setTimeout(() => {
      clearTimerRef.current = null;
      setFeedback((current) => (current?.kind === 'found' ? current : null));
    }, QR_FEEDBACK_HOLD_MS);
  }, [stopClearTimer]);

  useEffect(
    () => () => {
      generationRef.current += 1;
      stopClearTimer();
    },
    [stopClearTimer],
  );

  const handleDecode = useCallback(
    (rawValue: string) => {
      if (isDoneRef.current || isBusyRef.current) return;
      const value = rawValue.trim();
      const now = Date.now();
      const cooldownUntil = cooldownRef.current.get(value);
      if (cooldownUntil != null && cooldownUntil > now) {
        // Still in view: keep its message up without announcing it again.
        if (clearTimerRef.current != null) holdFeedback();
        return;
      }

      function found(id: number, fallbackCode: string | null) {
        isDoneRef.current = true;
        stopClearTimer();
        const known = boxesRef.current.find((box) => box.id === id);
        const box = {
          id,
          code: known?.global_code ?? fallbackCode,
          species: known?.species?.scientific_name ?? null,
        };
        triggerHaptic(FOUND_HAPTIC);
        setFeedback({ kind: 'found', box });
        onFoundRef.current(box);
      }

      function warn(kind: 'unknown' | 'foreign' | 'network') {
        cooldownRef.current.set(value, Date.now() + QR_RESCAN_COOLDOWN_MS);
        setFeedback((current) => (current?.kind === kind ? current : { kind }));
        holdFeedback();
      }

      const target = getQrScanTarget(value, boxesRef.current);
      if (target.kind === 'box') return found(target.boxId, null);
      if (target.kind === 'foreign') return warn('foreign');

      // Always resolve on the server in the active institution.
      const lookup =
        target.kind === 'global'
          ? apiGet<{ id: number; global_code: string }>(
              `/api/boxes/global/${target.globalId}/`,
            ).then((box) => ({ id: box.id, code: box.global_code }))
          : resolveRef
              .current(target.code)
              .then((id) => (id == null ? null : { id, code: target.code }));
      const generation = generationRef.current;
      isBusyRef.current = true;
      void lookup
        .then((box) => {
          if (generation !== generationRef.current || isDoneRef.current) return;
          if (box) found(box.id, box.code);
          else warn(isForeignQrValue(value) ? 'foreign' : 'unknown');
        })
        .catch((error: unknown) => {
          if (generation !== generationRef.current || isDoneRef.current) return;
          warn(isNetworkFailure(error) ? 'network' : 'unknown');
        })
        .finally(() => {
          isBusyRef.current = false;
        });
    },
    [holdFeedback, stopClearTimer],
  );

  const clearFeedback = useCallback(() => {
    stopClearTimer();
    setFeedback((current) => (current?.kind === 'found' ? current : null));
  }, [stopClearTimer]);

  return { feedback, handleDecode, clearFeedback };
}
