import type { IScannerControls } from '@zxing/browser';
import { useCallback, useEffect, useRef, useState } from 'react';

export type QrCameraError =
  | 'denied'
  | 'missing'
  | 'busy'
  | 'insecure'
  | 'unsupported'
  | 'failed';

export type QrCameraState =
  | { status: 'idle' }
  | { status: 'starting' }
  | { status: 'live' }
  | { status: 'error'; error: QrCameraError };

// Rear camera first; the decoder reads the whole picture, not only the frame.
const CAMERA_CONSTRAINTS: MediaStreamConstraints = {
  video: { facingMode: { ideal: 'environment' } },
  audio: false,
};

export function getQrCameraError(error: unknown): QrCameraError {
  const name = error instanceof Error ? error.name : '';
  if (
    ['NotAllowedError', 'PermissionDeniedError', 'SecurityError'].includes(name)
  )
    return 'denied';
  if (
    ['NotFoundError', 'DevicesNotFoundError', 'OverconstrainedError'].includes(
      name,
    )
  )
    return 'missing';
  if (['NotReadableError', 'TrackStartError', 'AbortError'].includes(name))
    return 'busy';
  return 'failed';
}

function usePageVisible() {
  const [isVisible, setIsVisible] = useState(
    () =>
      typeof document === 'undefined' || document.visibilityState !== 'hidden',
  );
  useEffect(() => {
    function update() {
      setIsVisible(document.visibilityState !== 'hidden');
    }
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  return isVisible;
}

/**
 * Runs the QR camera while `active` and the page is visible, and stops every
 * track otherwise (hidden page, inactive, unmount). The lamp is offered only
 * when the camera track really supports it, and is off whenever it stops.
 */
export function useQrCamera({
  active,
  onDecode,
}: {
  active: boolean;
  onDecode: (value: string) => void;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const controlsRef = useRef<IScannerControls | null>(null);
  const onDecodeRef = useRef(onDecode);
  onDecodeRef.current = onDecode;
  const isPageVisible = usePageVisible();
  const isRunning = active && isPageVisible;
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<QrCameraState>({ status: 'idle' });
  const [torch, setTorch] = useState({ available: false, on: false });

  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` restarts the camera on retry.
  useEffect(() => {
    if (!isRunning) {
      setState((current) =>
        current.status === 'error' ? current : { status: 'idle' },
      );
      return;
    }
    let isCancelled = false;
    let controls: IScannerControls | null = null;
    setState({ status: 'starting' });
    setTorch({ available: false, on: false });

    function fail(error: QrCameraError) {
      if (!isCancelled) setState({ status: 'error', error });
    }

    async function start() {
      if (!window.isSecureContext) return fail('insecure');
      if (!navigator.mediaDevices?.getUserMedia) return fail('unsupported');
      try {
        const { BrowserQRCodeReader } = await import('@zxing/browser');
        const video = videoRef.current;
        if (isCancelled || !video) return;
        const reader = new BrowserQRCodeReader();
        const started = await reader.decodeFromConstraints(
          CAMERA_CONSTRAINTS,
          video,
          (result) => {
            if (result && !isCancelled) onDecodeRef.current(result.getText());
          },
        );
        if (isCancelled) {
          started.stop();
          return;
        }
        controls = started;
        controlsRef.current = started;
        setState({ status: 'live' });
        setTorch({
          available: typeof started.switchTorch === 'function',
          on: false,
        });
      } catch (error) {
        fail(getQrCameraError(error));
      }
    }

    void start();
    return () => {
      isCancelled = true;
      controlsRef.current = null;
      // zxing turns the lamp off when it stops a torch-capable track.
      controls?.stop();
    };
  }, [isRunning, attempt]);

  const retry = useCallback(() => setAttempt((value) => value + 1), []);

  const torchOnRef = useRef(false);
  torchOnRef.current = torch.on;
  const toggleTorch = useCallback(() => {
    const controls = controlsRef.current;
    if (!controls?.switchTorch) return;
    const next = !torchOnRef.current;
    setTorch({ available: true, on: next });
    void controls.switchTorch(next).catch(() => {
      if (controlsRef.current === controls)
        setTorch({ available: false, on: false });
    });
  }, []);

  return {
    videoRef,
    state,
    torch: isRunning ? torch : { available: false, on: false },
    retry,
    toggleTorch,
  };
}
