import { getLanguageLocale, type Translator } from '../i18n';
import { calendarDayNumber } from '../utils/dateFormat';
import styles from './ProfileSecurity.module.css';

export default function ProfileSessionDates({
  signedIn,
  lastActivity,
  now,
  t,
}: {
  signedIn: string | null;
  lastActivity: string | null;
  now: Date;
  t: Translator;
}) {
  const locale = getLanguageLocale(t.language);
  const signInTime = renderTime(signedIn, false);
  const activityTime = renderTime(lastActivity, true);
  if (!signInTime && !activityTime) return null;

  const text =
    signInTime && activityTime
      ? t('profileSessionDatesText')
      : signInTime
        ? t('profileSessionSignedIn')
        : t('profileSessionLastActivity');
  return (
    <p className={`muted ${styles.dates}`}>
      {text.split(/(\{signIn\}|\{activity\})/).map((part) => {
        if (part === '{signIn}') return signInTime;
        if (part === '{activity}') return activityTime;
        return part;
      })}
    </p>
  );

  function renderTime(value: string | null, relative: boolean) {
    if (!value) return null;
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return null;

    const dayDifference = calendarDayNumber(date) - calendarDayNumber(now);
    const exact = new Intl.DateTimeFormat(locale, {
      day: 'numeric',
      month: 'long',
      year: date.getFullYear() === now.getFullYear() ? undefined : 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(date);
    if (relative && (dayDifference === 0 || dayDifference === -1)) {
      const day = new Intl.RelativeTimeFormat(locale, {
        numeric: 'auto',
      }).format(dayDifference, 'day');
      const time = new Intl.DateTimeFormat(locale, {
        timeStyle: 'short',
      }).format(date);
      return (
        <time key="activity" dateTime={value} title={exact}>
          {t('profileSessionRelativeDateText')
            .replace('{day}', () => day)
            .replace('{time}', () => time)}
        </time>
      );
    }
    return (
      <time key={relative ? 'activity' : 'signIn'} dateTime={value}>
        {t('profileSessionAbsoluteDateText').replace('{date}', () => exact)}
      </time>
    );
  }
}
