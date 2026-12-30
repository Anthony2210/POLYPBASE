import { LoaderCircle } from 'lucide-react';
import {
  type FormEvent,
  type KeyboardEvent,
  type PointerEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

import { useIsDesktopApp } from '../hooks/useIsDesktopApp';
import { getLanguageLocale, type Translator } from '../i18n';
import ModalPortal from './ModalPortal';
import styles from './ProfilePhotoCropDialog.module.css';
import {
  centerPhotoCrop,
  drawPhotoCrop,
  encodeProfilePhoto,
  panPhotoCrop,
  type PhotoCrop,
  PROFILE_PHOTO_SIZE,
  zoomPhotoCrop,
} from './profilePhotoImage';

type Drag = {
  image: ImageBitmap;
  id: number;
  x: number;
  y: number;
  moved: boolean;
};
const KEYBOARD_STEP = 0.04;

export default function ProfilePhotoCropDialog({
  image,
  onCancel,
  onSave,
  t,
}: {
  image: ImageBitmap;
  onCancel: () => void;
  onSave: (jpeg: Blob) => Promise<void>;
  t: Translator;
}) {
  const titleId = useId();
  const hintId = useId();
  const zoomId = useId();
  const isDesktop = useIsDesktopApp();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const saveRef = useRef<HTMLButtonElement>(null);
  const drag = useRef<Drag | null>(null);
  const submitting = useRef(false);
  const [isBusy, setIsBusy] = useState(false);
  const [failedImage, setFailedImage] = useState<ImageBitmap | null>(null);
  const saveFailed = failedImage === image;
  const [previewFailed, setPreviewFailed] = useState(false);
  const [selection, setSelection] = useState(() => ({
    image,
    crop: centerPhotoCrop(image),
  }));
  const crop =
    selection.image === image ? selection.crop : centerPhotoCrop(image);
  if (selection.image !== image) setSelection({ image, crop });

  const previewUnavailable = isBusy || previewFailed;

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const opener = document.activeElement;
    dialog.showModal();
    previewRef.current?.focus({ preventScroll: true });
    return () => {
      dialog.close();
      if (opener instanceof HTMLElement && opener.isConnected)
        opener.focus({ preventScroll: true });
    };
  }, []);

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    try {
      drawPhotoCrop(canvas, image, crop);
      setPreviewFailed(false);
    } catch {
      setPreviewFailed(true);
    }
  }, [image, crop]);

  useLayoutEffect(() => {
    if (saveFailed) saveRef.current?.focus({ preventScroll: true });
  }, [saveFailed]);

  function updateCrop(update: (current: PhotoCrop) => PhotoCrop) {
    setSelection((current) => ({ image, crop: update(current.crop) }));
  }

  function cancel() {
    if (!submitting.current) onCancel();
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current || previewFailed) return;
    drag.current = null;
    submitting.current = true;
    titleRef.current?.focus({ preventScroll: true });
    setIsBusy(true);
    setFailedImage(null);
    try {
      // A successful save lets the parent unmount the dialog and close the bitmap.
      await onSave(await encodeProfilePhoto(image, crop));
    } catch {
      setFailedImage(image);
    } finally {
      submitting.current = false;
      setIsBusy(false);
    }
  }

  function moveWithKeys(event: KeyboardEvent<HTMLDivElement>) {
    if (previewUnavailable || event.altKey || event.ctrlKey || event.metaKey)
      return;
    const dx =
      Number(event.key === 'ArrowRight') - Number(event.key === 'ArrowLeft');
    const dy =
      Number(event.key === 'ArrowDown') - Number(event.key === 'ArrowUp');
    if (!dx && !dy) return;
    event.preventDefault();
    updateCrop((current) =>
      panPhotoCrop(image, current, dx * KEYBOARD_STEP, dy * KEYBOARD_STEP),
    );
  }

  function startDrag(event: PointerEvent<HTMLDivElement>) {
    if (
      previewUnavailable ||
      event.button !== 0 ||
      drag.current?.image === image
    )
      return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = {
      image,
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      moved: false,
    };
  }

  function moveDrag(event: PointerEvent<HTMLDivElement>) {
    const pointer = drag.current;
    if (
      previewUnavailable ||
      pointer?.image !== image ||
      pointer.id !== event.pointerId
    )
      return;
    const dx = event.clientX - pointer.x;
    const dy = event.clientY - pointer.y;
    if (!pointer.moved && Math.hypot(dx, dy) < 4) return;
    const { width, height } = event.currentTarget.getBoundingClientRect();
    drag.current = {
      ...pointer,
      x: event.clientX,
      y: event.clientY,
      moved: true,
    };
    updateCrop((current) =>
      panPhotoCrop(image, current, dx / width, dy / height),
    );
  }

  function clearDrag(event: PointerEvent<HTMLDivElement>) {
    if (drag.current?.id === event.pointerId) drag.current = null;
  }

  function finishDrag(event: PointerEvent<HTMLDivElement>) {
    const pointer = drag.current;
    if (!pointer || pointer.id !== event.pointerId) return;
    clearDrag(event);
    if (previewUnavailable || pointer.image !== image || pointer.moved) return;
    // Tapping recenters the point without requiring a dragging gesture.
    const { left, top, width, height } =
      event.currentTarget.getBoundingClientRect();
    const dx = (event.clientX - left) / width - 0.5;
    const dy = (event.clientY - top) / height - 0.5;
    updateCrop((current) => panPhotoCrop(image, current, -dx, -dy));
  }

  return (
    <ModalPortal>
      <dialog
        ref={dialogRef}
        className={styles.dialog}
        data-touch-layout={!isDesktop}
        aria-labelledby={titleId}
        onCancel={(event) => {
          event.preventDefault();
          cancel();
        }}
      >
        <h2 id={titleId} ref={titleRef} className={styles.title} tabIndex={-1}>
          {t('profilePhotoCropTitle')}
        </h2>
        <form className={styles.form} onSubmit={save}>
          <div className={styles.previewField}>
            <div
              ref={previewRef}
              className={styles.preview}
              // Scope application mode to the editor so screen readers pass its arrow keys through.
              role="application"
              aria-label={t('profilePhotoCropLabel')}
              aria-describedby={hintId}
              aria-disabled={previewUnavailable || undefined}
              tabIndex={previewUnavailable ? -1 : 0}
              onKeyDown={moveWithKeys}
              onPointerDown={startDrag}
              onPointerMove={moveDrag}
              onPointerUp={finishDrag}
              onPointerCancel={clearDrag}
              onLostPointerCapture={clearDrag}
            >
              <canvas
                ref={canvasRef}
                width={PROFILE_PHOTO_SIZE}
                height={PROFILE_PHOTO_SIZE}
              />
            </div>
            <p id={hintId} className={styles.hint}>
              {t('profilePhotoCropHint')}
            </p>
          </div>
          <div className={styles.zoom}>
            <label htmlFor={zoomId}>{t('profilePhotoZoom')}</label>
            <input
              id={zoomId}
              type="range"
              min={100}
              max={400}
              step={5}
              value={Math.round(crop.zoom * 100)}
              aria-valuetext={new Intl.NumberFormat(
                getLanguageLocale(t.language),
                { style: 'percent' },
              ).format(crop.zoom)}
              disabled={previewUnavailable}
              onChange={(event) => {
                const zoom = event.currentTarget.valueAsNumber / 100;
                updateCrop((current) => zoomPhotoCrop(image, current, zoom));
              }}
            />
          </div>
          <p className={styles.hint}>{t('profilePhotoVisibilityNotice')}</p>
          <div
            role="alert"
            className={saveFailed || previewFailed ? 'inline-error' : 'sr-only'}
          >
            {saveFailed || previewFailed ? t('profilePhotoSaveError') : null}
          </div>
          <div className={styles.actions}>
            <button
              type="button"
              className="secondary-button"
              disabled={isBusy}
              onClick={cancel}
            >
              {t('cancel')}
            </button>
            <button
              ref={saveRef}
              type="submit"
              className="primary-button"
              disabled={previewUnavailable}
            >
              {isBusy && (
                <LoaderCircle aria-hidden="true" className={styles.spinner} />
              )}
              {t('commonSave')}
            </button>
          </div>
          <span role="status" className="sr-only">
            {isBusy ? t('loading') : null}
          </span>
        </form>
      </dialog>
    </ModalPortal>
  );
}
