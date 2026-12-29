"use client";

import { startTransition, useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertCircle, CloudUpload, Loader2 } from "lucide-react";
import {
  uploadConditionPhotoAction,
  uploadStagePhotoAction,
} from "@/app/(app)/stages/actions";
import { useKeyboardOpen } from "@/lib/use-keyboard-open";
import {
  OUTBOX_EVENT,
  bumpAttempts,
  giveUp,
  isLive,
  isNetworkError,
  listOutbox,
  removeFromOutbox,
  resetAllAttempts,
} from "@/lib/photo-outbox";
import { MAX_PHOTO_UPLOAD_BYTES } from "@/lib/photo-upload-limit";

/**
 * Floating pill (above the bottom nav) showing photos parked in the
 * offline outbox, and the engine that drains them: on app open, when
 * connectivity returns, and on a slow interval, queued photos are
 * re-uploaded through the same server action as a normal upload.
 *
 * Safety:
 * - Web Locks guard the drain, so two tabs/windows can't upload the
 *   same photo concurrently (per-tab ref remains as a fallback).
 * - Each photo carries its outbox id as client_key → deterministic
 *   storage path server-side → a re-send of an already-delivered photo
 *   is recognised there and counts as delivered.
 * - Photos the uploader on screen is still sending (live) are skipped.
 * - Items are only removed after success. One that fails is counted and
 *   SKIPPED, so it never holds up the photos behind it; after
 *   MAX_ATTEMPTS the pill flips to a tappable "couldn't upload — tap to
 *   retry". One too large for the request limit is given up on at once
 *   (tap removes it). Only being plainly offline stops the run.
 * - The page refreshes once at the end of a run that delivered anything.
 */
const MAX_ATTEMPTS = 8;

function isAlreadyDelivered(e: unknown): boolean {
  const msg = String((e as Error)?.message ?? e ?? "").toLowerCase();
  return msg.includes("already exists") || msg.includes("duplicate");
}

export default function PhotoOutboxPill() {
  const router = useRouter();
  const [pending, setPending] = useState(0);
  const [failed, setFailed] = useState(0);
  const [tooLarge, setTooLarge] = useState(0);
  const [draining, setDraining] = useState(false);
  const drainingRef = useRef(false);
  // Fixed-bottom element — hide while the iOS keyboard is open (same
  // stranded-mid-screen problem as the tab bar).
  const keyboardOpen = useKeyboardOpen();

  const refreshCounts = useCallback(async () => {
    try {
      // Live items are the uploader's own, shown on its tiles, not here.
      const items = (await listOutbox()).filter((i) => !isLive(i));
      setPending(items.filter((i) => (i.attempts ?? 0) < MAX_ATTEMPTS).length);
      setFailed(items.filter((i) => (i.attempts ?? 0) >= MAX_ATTEMPTS).length);
      setTooLarge(items.filter((i) => i.failure === "too_large").length);
    } catch {
      // IndexedDB unavailable (private mode) — pill just stays hidden.
    }
  }, []);

  const drain = useCallback(async () => {
    if (drainingRef.current) return;
    if (typeof navigator !== "undefined" && !navigator.onLine) return;

    const run = async () => {
      drainingRef.current = true;
      setDraining(true);
      let delivered = 0;
      try {
        const items = await listOutbox();
        for (const item of items) {
          if (!navigator.onLine) break; // plainly offline — retry later
          if ((item.attempts ?? 0) >= MAX_ATTEMPTS) continue;
          if (isLive(item)) continue; // the uploader on screen has it
          if (item.blob.size > MAX_PHOTO_UPLOAD_BYTES) {
            // Can never pass the request limit; don't let it block.
            await giveUp(item, "too_large", MAX_ATTEMPTS);
            continue;
          }
          try {
            const fd = new FormData();
            fd.set(
              "file",
              new File([item.blob], item.name || "photo.jpg", {
                type: item.type || "image/jpeg",
              }),
            );
            fd.set("client_key", item.id);
            // Condition photos go back into the condition set; anything
            // else (incl. items queued before `kind` existed) is listing.
            const res =
              item.kind === "condition"
                ? await uploadConditionPhotoAction(item.stageId, fd)
                : await uploadStagePhotoAction(item.stageId, fd);
            if (res && res.ok === false) {
              if (res.code === "too_large") {
                await giveUp(item, "too_large", MAX_ATTEMPTS);
              } else {
                // Server said no — count it and move on to the next one.
                await bumpAttempts(item);
                console.error("[photo-outbox] upload refused:", item.id, res.error);
              }
              continue;
            }
            await removeFromOutbox(item.id);
            delivered++;
          } catch (e) {
            if (isAlreadyDelivered(e)) {
              // A previous attempt landed but we never saw the response.
              await removeFromOutbox(item.id);
              delivered++;
              continue;
            }
            if (!navigator.onLine) break;
            // A network-shaped failure while online (a dropped request,
            // a gateway page) or anything else: count it and skip past,
            // so one bad photo can't stall the queue.
            await bumpAttempts(item);
            console.error(
              "[photo-outbox] upload failed:",
              item.id,
              isNetworkError(e) ? "(network)" : "",
              e,
            );
          }
        }
      } finally {
        drainingRef.current = false;
        setDraining(false);
        void refreshCounts();
        // One refresh for the whole run, not one per photo.
        if (delivered > 0) startTransition(() => router.refresh());
      }
    };

    // Cross-tab exclusivity — skip if another tab is already draining.
    const locks = (navigator as any).locks;
    if (locks?.request) {
      await locks.request(
        "shs-photo-outbox-drain",
        { ifAvailable: true },
        async (lock: unknown) => {
          if (!lock) return;
          await run();
        },
      );
    } else {
      await run();
    }
  }, [refreshCounts, router]);

  useEffect(() => {
    void refreshCounts();
    // Drain shortly after app open (photos queued last session).
    const boot = setTimeout(() => void drain(), 4000);
    const onOnline = () => void drain();
    const onChanged = () => {
      void refreshCounts();
      void drain();
    };
    window.addEventListener("online", onOnline);
    window.addEventListener(OUTBOX_EVENT, onChanged);
    const interval = setInterval(() => void drain(), 60_000);
    return () => {
      clearTimeout(boot);
      clearInterval(interval);
      window.removeEventListener("online", onOnline);
      window.removeEventListener(OUTBOX_EVENT, onChanged);
    };
  }, [drain, refreshCounts]);

  const total = pending + failed;
  if (total === 0 || keyboardOpen) return null;

  // When every failed photo is too large, a tap clears them (a retry
  // can't help); otherwise it retries the failed ones.
  const onlyTooLarge = failed > 0 && tooLarge === failed;
  const retryFailed = () => {
    void (async () => {
      if (onlyTooLarge) {
        const items = await listOutbox();
        for (const i of items) {
          if (i.failure === "too_large") await removeFromOutbox(i.id);
        }
        await refreshCounts();
        return;
      }
      await resetAllAttempts();
      await drain();
    })();
  };

  return (
    <button
      type="button"
      onClick={failed > 0 && !draining ? retryFailed : undefined}
      role="status"
      className={`fixed left-1/2 -translate-x-1/2 z-[1250] flex items-center gap-2 rounded-full px-3.5 py-2 text-xs font-medium shadow-lg ${
        failed > 0 && !draining
          ? "bg-rose-700 text-white"
          : "bg-slate-900 text-white dark:bg-white dark:text-slate-900"
      }`}
      style={{ bottom: "calc(env(safe-area-inset-bottom, 0px) + 5.5rem)" }}
    >
      {draining ? (
        <>
          <Loader2 size={13} className="animate-spin" />
          Uploading {pending} saved photo{pending === 1 ? "" : "s"}…
        </>
      ) : onlyTooLarge ? (
        <>
          <AlertCircle size={13} />
          {failed} photo{failed === 1 ? " is" : "s are"} too large to upload
          (over {MAX_PHOTO_UPLOAD_BYTES / 1048576} MB) — tap to remove
        </>
      ) : failed > 0 ? (
        <>
          <AlertCircle size={13} />
          {failed} photo{failed === 1 ? "" : "s"} couldn&rsquo;t upload — tap
          to retry
        </>
      ) : (
        <>
          <CloudUpload size={13} />
          {pending} photo{pending === 1 ? "" : "s"} saved — uploads when
          online
        </>
      )}
    </button>
  );
}
