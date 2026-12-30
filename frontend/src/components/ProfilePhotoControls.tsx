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
import styles from './ProfilePhotoControls.module.css';
import { loadProfilePhoto, ProfilePhotoImageError } from './profilePhotoImage';
import { RowActionMenu } from './RowActionMenu';
import UserBadge from './UserBadge';

type PhotoError =
  | 'profilePhotoLoadError'
  | 'profilePhotoTooLargeError'
  | 'profilePhotoUnreadableError'
  | 'profilePhotoRemoveError'
  | 'profilePhotoVisibilityError';
type PhotoStatus = 'profilePhotoLoading' | 'profilePhotoRemoving' | 'saving';
type PhotoMenuAction = 'pick' | 'toggle-visibility' | 'remove';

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
    <div
      className={styles.feedback}
      data-visible={error || status ? '' : undefined}
    >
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
  );
}

export default function ProfilePhotoControls({
  children,
  initials,
  isPhoneLayout,
  photo,
  t,
}: {
  children: ReactNode;
  initials: string;
  isPhoneLayout: boolean;
  photo: ProfilePhotoResource;
  t: Translator;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const pendingDecode = useRef<AbortController | null>(null);
  const [image, setImage] = useState<ImageBitmap | null>(null);
  const [removing, setRemoving] = useState(false);
  const [updatingVisibility, setUpdatingVisibility] = useState(false);
  const [decoding, setDecoding] = useState(false);
  const [error, setError] = useState<PhotoError | null>(null);
  const status: PhotoStatus | null = removing
    ? 'profilePhotoRemoving'
    : updatingVisibility
      ? 'saving'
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

  async function toggleVisibility() {
    if (disabled || !photo.url) return;
    setUpdatingVisibility(true);
    setError(null);
    try {
      await photo.changeVisibility(!photo.visibleToColleagues);
    } catch {
      setError('profilePhotoVisibilityError');
    } finally {
      setUpdatingVisibility(false);
    }
  }

  return (
    <div
      className={styles.identity}
      data-phone-layout={isPhoneLayout ? '' : undefined}
    >
      <RowActionMenu<PhotoMenuAction>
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
                  action: 'toggle-visibility',
                  label: t(
                    photo.visibleToColleagues
                      ? 'profilePhotoHideFromMembers'
                      : 'profilePhotoShowToMembers',
                  ),
                },
                {
                  action: 'remove',
                  label: t('profilePhotoRemove'),
                  danger: true,
                },
              ]
            : [{ action: 'pick', label: t('profilePhotoAdd') }]
        }
        footer={
          photo.url ? undefined : (
            <p className={styles.visibilityNotice}>
              {t('profilePhotoVisibilityNotice')}
            </p>
          )
        }
        onAction={(action) => {
          if (action === 'pick') fileInput.current?.click();
          else if (action === 'toggle-visibility') void toggleVisibility();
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
