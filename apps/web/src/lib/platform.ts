/**
 * Differences between the web app and the Mac/Windows apps (Tauri).
 * The desktop apps load the interface locally and talk to the team's server by address.
 */
export const isDesktop = import.meta.env.VITE_DESKTOP === '1';

const SERVER_KEY = 'sangamark.server';

/** Base address for API calls: '' on the web (same origin), the chosen server on desktop. */
export function serverUrl(): string {
  return isDesktop ? (localStorage.getItem(SERVER_KEY) ?? '') : '';
}

export function setServerUrl(url: string | null) {
  if (url) localStorage.setItem(SERVER_KEY, url.replace(/\/+$/, ''));
  else localStorage.removeItem(SERVER_KEY);
}

export function collabUrl(): string {
  if (!isDesktop) return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/collab`;
  return `${serverUrl().replace(/^http/, 'ws')}/collab`;
}

/** The address someone would open in a browser for a document. */
export function webLink(path: string): string {
  return `${isDesktop ? serverUrl() : location.origin}${path}`;
}

async function invoke<T>(cmd: string, args: Record<string, unknown>): Promise<T> {
  const core = await import('@tauri-apps/api/core');
  return core.invoke<T>(cmd, args);
}

/** Opens a web page: a new tab on the web, the default browser from the desktop apps. */
export function openExternal(url: string) {
  if (isDesktop) void invoke('open_external', { url }).catch(() => {});
  else window.open(url, '_blank', 'noopener,noreferrer');
}

/** Desktop: shows the system Save window and writes the file. False when cancelled. */
export const saveTextFile = (name: string, contents: string) => invoke<boolean>('save_text_file', { name, contents });

/** Secrets live in the macOS Keychain or Windows Credential Manager. */
export const secrets = {
  get: (key: string) => invoke<string | null>('secret_get', { key }),
  set: (key: string, value: string) => invoke<void>('secret_set', { key, value }),
  delete: (key: string) => invoke<void>('secret_delete', { key }),
};
