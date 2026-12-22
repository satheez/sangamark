/** The interface is in English, so dates are too; the person's region still sets the date order and clock. */
export const LOCALE = (() => {
  try {
    const { region } = new Intl.Locale(navigator.language);
    return region ? `en-${region}` : 'en';
  } catch {
    return 'en';
  }
})();

const rtf = new Intl.RelativeTimeFormat(LOCALE, { numeric: 'auto' });
const dateFmt = new Intl.DateTimeFormat(LOCALE, { day: 'numeric', month: 'short', year: 'numeric' });

/** "just now", "5 minutes ago", "yesterday", then a plain date after a week. */
export function timeAgo(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '';
  const diff = (new Date(iso).getTime() - now) / 1000;
  const abs = Math.abs(diff);
  if (abs < 45) return 'just now';
  if (abs < 3600) return rtf.format(Math.round(diff / 60), 'minute');
  if (abs < 86400) return rtf.format(Math.round(diff / 3600), 'hour');
  if (abs < 7 * 86400) return rtf.format(Math.round(diff / 86400), 'day');
  return dateFmt.format(new Date(iso));
}
