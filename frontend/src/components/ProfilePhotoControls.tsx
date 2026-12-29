import { Pencil } from 'lucide-react';
import {
  type ChangeEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from 'react';

import type { ProfilePhotoResource } from '../hooks/useProfilePhoto';
import type { Translator } from '../i18n';
import ProfilePhotoCropDialog from './ProfilePhotoCropDialog';
import { loadProfilePhoto, ProfilePhotoImageError } from './profilePhotoImage';
import styles from './ProfilePhotoControls.module.css';
import { RowActionMenu } from './RowActionMenu';
import UserBadge from './UserBadge';

const photoErrors = [
  'profilePhotoLoadError',
  'profilePhotoTooLargeError',
  'profilePhotoUnreadableError',
  'profilePhotoRemoveError',
] as const;
const photoStatuses = ['profilePhotoLoading', 'profilePhotoRemoving'] as const;
type PhotoError = (typeof photoErrors)[number];
type PhotoStatus = (typeof photoStatuses)[number];

function PhotoFeedback({
  error,
  status,
  onRetry,
  t,
}: {
  error: PhotoError | null;
  status: PhotoStatus | null;
  onRetry: () => void;
  t: Translator;
}) {
  return (
    <div className={styles.feedback}>
      {/* Reserve the tallest localized notice at the current width, even when idle. */}
      {[...photoErrors, ...photoStatuses].map((key) => (
        <div key={key} className={styles.feedbackSizer} aria-hidden="true">
          {t(key)}
          {key === 'profilePhotoLoadError' && (
            <span className={styles.retry}>{t('commonRetry')}</span>
          )}
        </div>
      ))}
      <div>
        <span role="status">{status ? t(status) : null}</span>
        <span className={styles.error} role="alert">
          {error ? t(error) : null}
        </span>
        {error === 'profilePhotoLoadError' && (
          <button
            type="button"
            className={`text-button ${styles.retry}`}
            onClick={onRetry}
          >
            {t('commonRetry')}
          </button>
        )}
      </div>
    </div>
  );
}

export default function ProfilePhotoControls({
  children,
  initials,
  photo,
  t,
}: {
  children: ReactNode;
  initials: string;
  photo: ProfilePhotoResource;
  t: Translator;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const pendingDecode = useRef<AbortController | null>(null);
  const [image, setImage] = useState<ImageBitmap | null>(null);
  const [removing, setRemoving] = useState(false);
  const [decoding, setDecoding] = useState(false);
  const [error, setError] = useState<PhotoError | null>(null);
  const status = removing
    ? 'profilePhotoRemoving'
    : photo.status === 'loading' || decoding
      ? 'profilePhotoLoading'
      : null;
  const disabled =
    photo.status !== 'ready' || status !== null || image !== null;

  useEffect(() => () => pendingDecode.current?.abort(), []);
  useEffect(() => () => image?.close(), [image]);

  async function chooseImage(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file || disabled) return;

    const controller = new AbortController();
    pendingDecode.current = controller;
    triggerRef.current?.focus({ preventScroll: true });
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
    if (disabled || !photo.url) return;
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

  return (
    <div className={styles.identity}>
      <RowActionMenu<'pick' | 'remove'>
        align="start"
        ariaLabel={t('profilePhotoMenuLabel')}
        disabled={disabled}
        focusableWhenDisabled
        menuClassName={styles.menu}
        triggerRef={triggerRef}
        trigger={{
          className: styles.trigger,
          content: (
            <>
              <UserBadge initials={initials} imageUrl={photo.url} />
              <span className={styles.pencil} aria-hidden="true">
                <Pencil />
              </span>
            </>
          ),
        }}
        actions={
          photo.url
            ? [
                { action: 'pick', label: t('profilePhotoChange') },
                {
                  action: 'remove',
                  label: t('profilePhotoRemove'),
                  danger: true,
                },
              ]
            : [{ action: 'pick', label: t('profilePhotoAdd') }]
        }
        onAction={(action) => {
          if (action === 'pick') fileInput.current?.click();
          else void remove();
        }}
      />
      <div className={styles.details}>
        {children}
        <PhotoFeedback
          error={photo.status === 'error' ? 'profilePhotoLoadError' : error}
          status={status}
          t={t}
          onRetry={() => {
            triggerRef.current?.focus({ preventScroll: true });
            photo.retryPhoto();
          }}
        />
      </div>
      <input
        ref={fileInput}
        type="file"
        accept="image/*"
        hidden
        onChange={chooseImage}
      />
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
