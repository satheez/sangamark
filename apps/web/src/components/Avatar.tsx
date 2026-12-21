import { userColor } from '@sangamark/shared';

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  return (parts[0]![0]! + (parts.length > 1 ? parts.at(-1)![0]! : '')).toUpperCase();
}

/** Round initials badge; `seed` (the user id) keeps the colour the same as their cursor. */
export function Avatar({ name, seed, size = 30 }: { name: string; seed?: string; size?: number }) {
  return (
    <span
      className="avatar"
      style={{ width: size, height: size, background: userColor(seed ?? name), fontSize: size * 0.4 }}
      aria-hidden="true"
    >
      {initials(name)}
    </span>
  );
}
