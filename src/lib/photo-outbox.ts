/**
 * IndexedDB outbox for stage photos taken with no signal.
 *
 * Every photo picked on a stage is stored here BEFORE it is uploaded and
 * removed once the upload succeeds, so a photo survives a dropped
 * connection, a closed tab or a crash mid-upload. While the uploader is
 * still trying it, the item is marked live (`liveUntil`) so the drain
 * leaves it alone; it is released straight away when that try fails, or
 * on its own after a couple of minutes if the tab went away.
 * PhotoOutboxPill drains the queue whenever connectivity returns.
 *
 * Client-side only. Blobs persist across app restarts (IndexedDB), so
 * a photo shot in a dead-zone house survives closing the app in the
 * driveway.
 */

export type OutboxPhoto = {
  id: string;
  stageId: string;
  name: string;
  type: string;
  blob: Blob;
  /** Which photo set it uploads into. Missing = "listing" (items queued
   *  before condition photos existed). */
  kind?: "listing" | "condition";
  createdAt: number;
  attempts: number;
  /** Until this time (ms) the uploader on screen owns it; the drain
   *  skips it. Missing / past = free for the drain. */
  liveUntil?: number;
  /** Set when the drain gave up for good on this one (see `giveUp`). */
  failure?: "too_large";
};

/** How long a picked photo stays with its uploader before the drain may
 *  take it over (covers a tab closed in the middle of an upload). */
export const LIVE_UPLOAD_MS = 2 * 60 * 1000;

/** True while the uploader on screen still owns this item. */
export function isLive(item: OutboxPhoto, now: number = Date.now()): boolean {
  return (item.liveUntil ?? 0) > now;
}

const DB_NAME = "shs-photo-outbox";
const STORE = "photos";

/** Fired on window whenever the outbox contents change. */
export const OUTBOX_EVENT = "photo-outbox-changed";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) {
        req.result.createObjectStore(STORE, { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function tx<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const t = db.transaction(STORE, mode);
        const req = run(t.objectStore(STORE));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
        t.oncomplete = () => db.close();
        t.onabort = () => db.close();
      }),
  );
}

function notify() {
  try {
    window.dispatchEvent(new Event(OUTBOX_EVENT));
  } catch {
    // Non-window contexts don't need the signal.
  }
}

export async function addToOutbox(
  item: Omit<OutboxPhoto, "createdAt" | "attempts" | "failure">,
): Promise<void> {
  await tx("readwrite", (s) =>
    s.put({ ...item, createdAt: Date.now(), attempts: 0 }),
  );
  notify();
}

export async function listOutbox(): Promise<OutboxPhoto[]> {
  const items = await tx<OutboxPhoto[]>("readonly", (s) => s.getAll());
  return (items ?? []).sort((a, b) => a.createdAt - b.createdAt);
}

export async function removeFromOutbox(id: string): Promise<void> {
  await tx("readwrite", (s) => s.delete(id));
  notify();
}

/** Hand a live item over to the drain (its upload on screen failed). */
export async function releaseFromUploader(id: string): Promise<void> {
  const item = await tx<OutboxPhoto | undefined>("readonly", (s) => s.get(id));
  if (!item) return;
  await tx("readwrite", (s) => s.put({ ...item, liveUntil: 0 }));
  notify();
}

/** Stop retrying this one (e.g. too large to ever upload). */
export async function giveUp(
  item: OutboxPhoto,
  failure: NonNullable<OutboxPhoto["failure"]>,
  attempts: number,
): Promise<void> {
  await tx("readwrite", (s) => s.put({ ...item, attempts, failure }));
}

export async function bumpAttempts(item: OutboxPhoto): Promise<void> {
  await tx("readwrite", (s) =>
    s.put({ ...item, attempts: (item.attempts ?? 0) + 1 }),
  );
}

export async function outboxCount(): Promise<number> {
  return await tx<number>("readonly", (s) => s.count());
}

export async function clearOutbox(): Promise<void> {
  await tx("readwrite", (s) => s.clear());
  notify();
}

/** Give permanently-failed items another chance (pill's tap-to-retry). */
export async function resetAllAttempts(): Promise<void> {
  const items = await listOutbox();
  for (const item of items) {
    // A photo too large to upload stays failed: retrying can't help.
    if ((item.attempts ?? 0) > 0 && !item.failure) {
      await tx("readwrite", (s) => s.put({ ...item, attempts: 0 }));
    }
  }
  notify();
}

/**
 * Wipe everything offline support persists — cached pages/images and
 * the photo outbox. Called on sign-out so a shared device can't read
 * another user's cached pages offline, and queued photos can't upload
 * under the next person's session.
 */
export async function clearOfflineData(): Promise<void> {
  try {
    await clearOutbox();
  } catch {
    // IndexedDB unavailable — nothing queued to clear.
  }
  try {
    if (typeof caches !== "undefined") {
      const names = await caches.keys();
      await Promise.all(
        names.filter((n) => n.startsWith("shs-")).map((n) => caches.delete(n)),
      );
    }
  } catch {
    // Cache API unavailable — nothing cached to clear.
  }
}

/** True for errors that mean "no/poor connectivity", not "server said no". */
export function isNetworkError(e: unknown): boolean {
  if (typeof navigator !== "undefined" && !navigator.onLine) return true;
  const err = e as Error | undefined;
  // Browser-level network failures are TypeErrors. Messages vary by
  // engine AND locale (WebKit localizes them), so don't keyword-match:
  // genuine server-side action errors surface as plain Error, never
  // TypeError, making the name alone a safe discriminator.
  if (err?.name === "TypeError") return true;
  const msg = String(err?.message ?? e ?? "").toLowerCase();
  return (
    // Next throws this plain Error when a server action's response
    // isn't the expected payload — e.g. a gateway 502/timeout page on a
    // flaky link. (True server-side action errors carry a digest
    // message instead.)
    msg.includes("unexpected response") ||
    msg.includes("timed out") ||
    msg.includes("network") ||
    msg.includes("connection") ||
    msg.includes("load failed") ||
    msg.includes("hostname") ||
    msg.includes("internet")
  );
}
