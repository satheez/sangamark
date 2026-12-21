import type { PresenceUser, WorkspaceEvent } from '@sangamark/shared';

type Listener = (e: WorkspaceEvent) => void;

/**
 * In-process event fan-out to every signed-in browser and app.
 * A multi-process install would put Redis pub/sub behind this.
 */
export class EventBus {
  private listeners = new Set<Listener>();

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  publish(e: WorkspaceEvent): void {
    for (const fn of this.listeners) {
      try {
        fn(e);
      } catch {
        /* a broken stream must not stop the others */
      }
    }
  }

  get size(): number {
    return this.listeners.size;
  }
}

/** Tracks open document connections per user, for "who is here" dots and avatars. */
export class Presence {
  /** docId -> socketId -> user */
  private docs = new Map<string, Map<string, PresenceUser>>();

  constructor(private bus: EventBus) {}

  join(docId: string, socketId: string, user: PresenceUser): void {
    let sockets = this.docs.get(docId);
    if (!sockets) this.docs.set(docId, (sockets = new Map()));
    sockets.set(socketId, user);
    this.emit(docId);
  }

  leave(docId: string, socketId: string): void {
    const sockets = this.docs.get(docId);
    if (!sockets?.delete(socketId)) return;
    if (sockets.size === 0) this.docs.delete(docId);
    this.emit(docId);
  }

  users(docId: string): PresenceUser[] {
    const unique = new Map<string, PresenceUser>();
    for (const u of this.docs.get(docId)?.values() ?? []) unique.set(u.id, u);
    return [...unique.values()];
  }

  snapshot(): Record<string, PresenceUser[]> {
    const out: Record<string, PresenceUser[]> = {};
    for (const docId of this.docs.keys()) out[docId] = this.users(docId);
    return out;
  }

  private emit(docId: string) {
    this.bus.publish({ type: 'presence', docId, users: this.users(docId) });
  }
}
