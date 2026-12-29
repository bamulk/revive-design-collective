import { NextRequest, NextResponse } from "next/server";
import { cronAuthFailure } from "@/lib/cron-auth";
import { runPhotoReminderCheck, runCrewAssignmentReleaseCheck } from "@/lib/notify";
import { runPaymentReminderCheck } from "@/lib/payment-reminders";
import { runUnsignedContractCheck } from "@/lib/unsigned-alerts";

/**
 * Daily cron endpoint — two reminder sweeps in one run (Vercel cron
 * slots are limited per plan, so new dailies piggyback here):
 *
 * 1. Photo nag: push admins about scheduled stages 3 days out that
 *    have zero photos uploaded.
 * 2. Payment reminders: email clients whose stage/extension invoices
 *    are unpaid — one email per (client, secondary recipient) pair so a
 *    CC'd party never sees another transaction's invoice; first nudge
 *    ~5 days after the invoice email, then every 3 days (see
 *    src/lib/payment-reminders.ts for the skip rules and safety valves).
 * 3. Unsigned-agreement alert: email admins about stages staging
 *    TOMORROW whose agreement isn't signed — unsigned stages never get
 *    invoiced, so these used to slip through silently.
 * 4. Crew release: push stagers their assignment the morning a job
 *    enters their 3-day visibility window (assignments made further
 *    out are held until then).
 *
 * Each pass runs in its own try/catch so a failure in one never
 * silently cancels the other.
 *
 * Auth: Vercel sends `Authorization: Bearer <CRON_SECRET>`. This route
 * FAILS CLOSED — if CRON_SECRET isn't set in the environment, it
 * refuses to run rather than letting anonymous GETs trigger real
 * client-facing billing email. (Set CRON_SECRET in Vercel env vars.)
 */
export const maxDuration = 300;

export async function GET(req: NextRequest) {
  const denied = cronAuthFailure(req, "reminders");
  if (denied) return denied;

  let photos: unknown = null;
  let photosError: string | null = null;
  try {
    photos = await runPhotoReminderCheck();
  } catch (e: any) {
    photosError = e?.message || "photo pass failed";
    console.error("[cron/reminders] photo pass failed:", e);
  }

  let payments: unknown = null;
  let paymentsError: string | null = null;
  try {
    payments = await runPaymentReminderCheck();
  } catch (e: any) {
    paymentsError = e?.message || "payment pass failed";
    console.error("[cron/reminders] payment pass failed:", e);
  }

  let unsigned: unknown = null;
  let unsignedError: string | null = null;
  try {
    unsigned = await runUnsignedContractCheck();
  } catch (e: any) {
    unsignedError = e?.message || "unsigned pass failed";
    console.error("[cron/reminders] unsigned pass failed:", e);
  }

  let crew: unknown = null;
  let crewError: string | null = null;
  try {
    crew = await runCrewAssignmentReleaseCheck();
  } catch (e: any) {
    crewError = e?.message || "crew pass failed";
    console.error("[cron/reminders] crew pass failed:", e);
  }

  console.log("[cron/reminders]", {
    crew,
    crewError,
    photos,
    photosError,
    payments,
    paymentsError,
    unsigned,
    unsignedError,
  });
  return NextResponse.json({
    ok: !photosError && !paymentsError && !unsignedError && !crewError,
    crew,
    crewError,
    photos,
    photosError,
    payments,
    paymentsError,
    unsigned,
    unsignedError,
  });
}
