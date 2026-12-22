import type { ActivityEntry, VersionSummary } from '@sangamark/shared';
import { LOCALE } from './time';

const ROLE: Record<string, string> = { viewer: 'Viewer', commenter: 'Commenter', editor: 'Editor' };
const place = (p: unknown) => (p && typeof p === 'object' && 'title' in p ? `“${String((p as { title: unknown }).title)}”` : 'the top level');

/** A short sentence for one changelog entry, without the person's name. */
export function describeActivity(a: ActivityEntry, opts: { inFolder: boolean }): string {
  const d = a.details as Record<string, unknown>;
  const it = opts.inFolder ? `“${a.node.title}”` : 'this';
  switch (a.action) {
    case 'created':
      return d.copiedFrom ? `made ${it} from a version of “${(d.copiedFrom as { title: string }).title}”` : `created ${it}`;
    case 'edited':
      return opts.inFolder ? `edited ${it}` : 'edited';
    case 'renamed':
      return `renamed “${d.from}” to “${d.to}”`;
    case 'moved':
      return `moved ${it} from ${place(d.from)} to ${place(d.to)}`;
    case 'trashed':
      return `moved ${it} to Trash`;
    case 'restored':
      return `restored ${it} from Trash`;
    case 'item_added':
      return `added “${d.title}”`;
    case 'item_trashed':
      return `moved “${d.title}” to Trash`;
    case 'shared':
      return `shared ${it} with ${d.with} as ${ROLE[String(d.role)] ?? d.role}`;
    case 'unshared':
      return `removed ${d.with}’s access${opts.inFolder ? ` to ${it}` : ''}`;
    case 'role_changed':
      return `changed ${d.with} from ${ROLE[String(d.from)] ?? d.from} to ${ROLE[String(d.role)] ?? d.role}`;
    case 'link_changed':
      return d.role ? `turned on link access (${ROLE[String(d.role)] ?? d.role})` : 'turned off link access';
    case 'restricted':
      return d.on ? `restricted ${it}` : `removed the restriction on ${it}`;
    case 'owner_changed':
      return `made ${d.to} the owner${opts.inFolder ? ` of ${it}` : ''}`;
    case 'version_named':
      return `named a version “${d.name}”`;
    case 'version_restored':
      return d.name ? `restored the version “${d.name}”` : `restored the version from ${formatFull(String(d.at))}`;
    default:
      return a.action.replace(/_/g, ' ');
  }
}

export function versionLabel(v: VersionSummary): string {
  if (v.name) return v.name;
  switch (v.kind) {
    case 'before-restore':
      return 'Before a restore';
    case 'offline-merge':
      return 'Offline changes';
    default:
      return '';
  }
}

const day = new Intl.DateTimeFormat(LOCALE, { weekday: 'long', day: 'numeric', month: 'long' });
const time = new Intl.DateTimeFormat(LOCALE, { hour: 'numeric', minute: '2-digit' });
const full = new Intl.DateTimeFormat(LOCALE, { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });

export const formatDay = (iso: string) => {
  const d = new Date(iso);
  const today = new Date();
  const yesterday = new Date(Date.now() - 86_400_000);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return day.format(d);
};
export const formatTime = (iso: string) => time.format(new Date(iso));
export const formatFull = (iso: string) => full.format(new Date(iso));

/** Groups items by calendar day, keeping their order. */
export function byDay<T>(items: T[], at: (t: T) => string): { day: string; items: T[] }[] {
  const out: { day: string; items: T[] }[] = [];
  for (const item of items) {
    const label = formatDay(at(item));
    const last = out.at(-1);
    if (last?.day === label) last.items.push(item);
    else out.push({ day: label, items: [item] });
  }
  return out;
}
