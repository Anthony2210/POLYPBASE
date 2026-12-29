import { type ChangeEvent, useEffect, useRef, useState } from 'react';

import type { ProfilePhotoResource } from '../hooks/useProfilePhoto';
import type { Translator } from '../i18n';
import ProfilePhotoCropDialog from './ProfilePhotoCropDialog';
import { loadProfilePhoto, ProfilePhotoImageError } from './profilePhotoImage';
import styles from './ProfilePhotoControls.module.css';

type PhotoError =
  | 'profilePhotoTooLargeError'
  | 'profilePhotoUnreadableError'
  | 'profilePhotoRemoveError';

export default function ProfilePhotoControls({
  photo,
  t,
}: {
  photo: ProfilePhotoResource;
  t: Translator;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  const chooseButton = useRef<HTMLButtonElement>(null);
  const pendingDecode = useRef<AbortController | null>(null);
  const [image, setImage] = useState<ImageBitmap | null>(null);
  const [removing, setRemoving] = useState(false);
  const [decoding, setDecoding] = useState(false);
  const [error, setError] = useState<PhotoError | null>(null);
  const busy =
    photo.status === 'loading' || decoding || removing || image !== null;

  useEffect(() => () => pendingDecode.current?.abort(), []);
  useEffect(() => () => image?.close(), [image]);

  async function chooseImage(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file || busy) return;

    const controller = new AbortController();
    pendingDecode.current = controller;
    chooseButton.current?.focus();
    setError(null);
    setDecoding(true);
    try {
      const bitmap = await loadProfilePhoto(file);
      if (controller.signal.aborted) bitmap.close();
      else setImage(bitmap);
    } catch (failure) {
      if (!controller.signal.aborted) {
        setError(
          failure instanceof ProfilePhotoImageError &&
            failure.code === 'tooLarge'
            ? 'profilePhotoTooLargeError'
            : 'profilePhotoUnreadableError',
        );
      }
    } finally {
      if (!controller.signal.aborted) setDecoding(false);
    }
  }

  async function remove() {
    if (busy || !photo.url) return;
    chooseButton.current?.focus();
    setRemoving(true);
    setError(null);
    try {
      await photo.changePhoto(null);
    } catch {
      setError('profilePhotoRemoveError');
    } finally {
      setRemoving(false);
    }
  }

  const visibleError =
    error ?? (photo.status === 'error' ? 'profilePhotoLoadError' : null);
  return (
    <div className={styles.controls}>
      <div className={styles.actions}>
        <button
          ref={chooseButton}
          className="secondary-button"
          type="button"
          aria-disabled={busy || undefined}
          onClick={() => {
            if (!busy) fileInput.current?.click();
          }}
        >
          {t('profilePhotoChange')}
        </button>
        <input
          ref={fileInput}
          type="file"
          accept="image/*"
          hidden
          onChange={chooseImage}
        />
        <button
          className="secondary-button"
          type="button"
          disabled={busy || !photo.url}
          onClick={remove}
        >
          {t('profilePhotoRemove')}
        </button>
        {photo.status === 'error' && (
          <button
            className="secondary-button"
            type="button"
            disabled={busy}
            onClick={photo.retryPhoto}
          >
            {t('commonRetry')}
          </button>
        )}
      </div>
      {visibleError && (
        <p className="inline-error" role="alert">
          {t(visibleError)}
        </p>
      )}
      <span className="sr-only" role="status">
        {busy && !image ? t('loading') : null}
      </span>
      {image && (
        <ProfilePhotoCropDialog
          image={image}
          onCancel={() => setImage(null)}
          onSave={async (jpeg) => {
            await photo.changePhoto(jpeg);
            setImage(null);
          }}
          t={t}
        />
      )}
    </div>
  );
}
