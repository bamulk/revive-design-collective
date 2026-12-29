import { NextResponse, type NextRequest } from "next/server";

/**
 * Shared auth check for every /api/cron/* route. Vercel sends
 * `Authorization: Bearer <CRON_SECRET>`.
 *
 * When CRON_SECRET is set, every route requires it, whatever the
 * options say: a missing or wrong bearer gets 401.
 *
 * When CRON_SECRET is not set the route refuses to run (503), except
 * where the caller passes `allowWhenUnset: true`. extension-reminders,
 * check-listing-status and plaid-sync ran without the secret before
 * this check existed, so they keep running (with a warning in the log)
 * until the secret is added; once it is, it is enforced on them too
 * with no code change.
 *
 * Returns the response to send back when the request must be refused,
 * or null when it may go ahead.
 */
export function cronAuthFailure(
  req: NextRequest,
  name: string,
  opts?: { allowWhenUnset?: boolean },
): NextResponse | null {
  const expected = process.env.CRON_SECRET;
  if (!expected) {
    if (opts?.allowWhenUnset) {
      console.warn(
        `[cron/${name}] CRON_SECRET is not set — running without the secret check. Set CRON_SECRET to require it.`,
      );
      return null;
    }
    console.error(
      `[cron/${name}] CRON_SECRET is not set — refusing to run (fail closed).`,
    );
    return NextResponse.json(
      { ok: false, error: "CRON_SECRET not configured" },
      { status: 503 },
    );
  }
  const auth = req.headers.get("authorization") ?? "";
  if (auth !== `Bearer ${expected}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  return null;
}
