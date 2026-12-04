import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  fetchListingStatus,
  isPendingLikeStatus,
} from "@/lib/property-lookup";

/**
 * Daily cron — refreshes the Zillow listing status on every still-
 * staged job with a zillow_url on file. The status is written to
 * stages.listing_status and surfaced on the dashboard's "Pending
 * listings" section (no email anymore — the dashboard shows it
 * directly).
 *
 * Auth via CRON_SECRET. Rate-limit-friendly: 750 ms between RapidAPI
 * calls so we don't burst the upstream.
 *
 * Each home gets one answer from the listing service
 * (src/lib/listing-service.ts, via fetchListingStatus):
 *   ok       the status is written, with the check time
 *   no_data  the service has nothing for the home: only the check time
 *   error    the service failed: nothing is written, only counted
 * The run stops early when the service looks down (the first
 * BREAKER_FIRST checks all failed, or BREAKER_IN_A_ROW failed in a row;
 * "no data" is an answer, not a failure), and when an answer says
 * QUOTA_RESERVE or fewer of the plan's monthly calls are left, keeping
 * them for the address lookups on the stage and estimate forms.
 */
export const maxDuration = 300;

const BREAKER_FIRST = 6;
const BREAKER_IN_A_ROW = 10;
const QUOTA_RESERVE = 30;

export async function GET(req: NextRequest) {
  const expected = process.env.CRON_SECRET;
  if (expected) {
    const auth = req.headers.get("authorization") ?? "";
    if (auth !== `Bearer ${expected}`) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
  }
  if (!process.env.RAPIDAPI_KEY) {
    return NextResponse.json(
      { ok: false, error: "RAPIDAPI_KEY not set" },
      { status: 500 },
    );
  }

  const supabase = createAdminClient();
  // No more "already notified" gate — we want to keep refreshing the
  // status daily so the dashboard reflects the current state (a row
  // can transition back from PENDING to FOR_SALE if a deal falls
  // through, etc.).
  const { data: stages, error } = await supabase
    .from("stages")
    .select("id, address, zillow_url")
    .eq("status", "staged")
    .eq("listing_monitor", true)
    .not("zillow_url", "is", null);

  if (error) {
    console.error("[cron/check-listing-status] query error:", error);
    return NextResponse.json(
      { ok: false, error: error.message },
      { status: 500 },
    );
  }

  let checked = 0;
  let ok = 0;
  let noData = 0;
  let errors = 0;
  let pending = 0;
  let firstTimePending = 0;
  let answered = false;
  let errorsInARow = 0;
  let quotaRemaining: number | null = null;
  let stoppedReason: "service_down" | "quota" | null = null;
  let lastError: string | null = null;

  for (const s of (stages ?? []) as any[]) {
    if (checked > 0) await sleep(750);
    const result = await fetchListingStatus(s.zillow_url as string);
    checked += 1;
    if (typeof result.quotaRemaining === "number") {
      quotaRemaining = result.quotaRemaining;
    }
    const checkedAt = new Date().toISOString();

    if (result.kind === "error") {
      // The service failed: nothing is known about this home, so its
      // last check time stays as it was.
      errors += 1;
      errorsInARow += 1;
      lastError = result.detail;
    } else {
      answered = true;
      errorsInARow = 0;
    }

    if (result.kind === "no_data") {
      noData += 1;
      // Stamp the check timestamp so we know we tried.
      await supabase
        .from("stages")
        .update({ listing_status_checked_at: checkedAt })
        .eq("id", s.id);
    } else if (result.kind === "ok") {
      ok += 1;
      const status = result.status;
      const triggered = isPendingLikeStatus(status);
      const patch: Record<string, unknown> = {
        listing_status: status,
        listing_status_checked_at: checkedAt,
      };
      if (triggered) {
        pending += 1;
        // Stamp first-time pending detection for diagnostics. Doesn't
        // gate anything anymore — the dashboard reads listing_status
        // directly.
        const { data: pre } = await supabase
          .from("stages")
          .select("listing_pending_notified_at")
          .eq("id", s.id)
          .single();
        if (!pre?.listing_pending_notified_at) {
          patch.listing_pending_notified_at = checkedAt;
          firstTimePending += 1;
        }
      } else {
        // Clear the first-pending timestamp if the listing came back
        // off contract, so the next time it goes pending we know.
        patch.listing_pending_notified_at = null;
      }
      await supabase.from("stages").update(patch).eq("id", s.id);
    }

    if (
      (!answered && errors >= BREAKER_FIRST) ||
      errorsInARow >= BREAKER_IN_A_ROW
    ) {
      stoppedReason = "service_down";
      break;
    }
    if (typeof result.quotaRemaining === "number" && result.quotaRemaining <= QUOTA_RESERVE) {
      stoppedReason = "quota";
      break;
    }
  }

  console.log(
    `[cron/check-listing-status] homes=${stages?.length ?? 0} checked=${checked} ok=${ok} noData=${noData} errors=${errors} pending=${pending} firstTimePending=${firstTimePending} stopped=${stoppedReason ?? "none"} quotaRemaining=${quotaRemaining ?? "unknown"}${lastError ? ` lastError="${lastError}"` : ""}`,
  );

  return NextResponse.json({
    ok: true,
    homes: stages?.length ?? 0,
    checked,
    statuses: ok,
    noData,
    errors,
    pending,
    firstTimePending,
    stoppedReason,
    quotaRemaining,
    lastError,
  });
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}
