"use client";

import { useRouter } from "next/navigation";
import { clearOfflineData } from "@/lib/photo-outbox";

/** Longest we hold up sign-out for the push clean-up (offline, slow). */
const PUSH_CLEANUP_MS = 2500;

/**
 * Remove this device's push subscription: the server row first (so the
 * next person on this device doesn't get this user's notifications), then
 * the browser's own subscription. Best-effort and time-boxed: with no
 * signal it gives up after PUSH_CLEANUP_MS and sign-out carries on (a
 * row left behind is removed the next time a push to it bounces).
 */
async function removeThisDevicePush(): Promise<void> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  const ctrl = new AbortController();
  const work = (async () => {
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = await reg?.pushManager?.getSubscription();
    if (!sub) return;
    try {
      await fetch("/api/push/subscribe", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ endpoint: sub.endpoint }),
        signal: ctrl.signal,
      });
    } catch {
      // Offline or timed out — still unsubscribe locally below.
    }
    await sub.unsubscribe().catch(() => false);
  })().catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      ctrl.abort();
      resolve();
    }, PUSH_CLEANUP_MS);
  });
  await Promise.race([work, timeout]);
  clearTimeout(timer);
}

export default function SignOutButton({
  redirectTo = "/login",
  className = "text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 underline",
  children,
}: {
  redirectTo?: string;
  className?: string;
  children?: React.ReactNode;
}) {
  const router = useRouter();
  return (
    <button
      onClick={async () => {
        // Push subscription first, while the session still exists (the
        // server delete needs it).
        await removeThisDevicePush();
        // Wipe offline caches + the photo outbox — a shared device must
        // not serve this user's cached pages offline or upload their
        // queued photos under the next session.
        await clearOfflineData();
        // Loaded on tap: the Supabase browser client is large, and this
        // button sits on every page.
        const { createClient } = await import("@/lib/supabase/client");
        await createClient().auth.signOut();
        router.push(redirectTo);
        router.refresh();
      }}
      className={className}
    >
      {children ?? "Sign out"}
    </button>
  );
}
