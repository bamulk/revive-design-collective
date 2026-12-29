import { NextResponse, type NextRequest } from "next/server";

/**
 * Shared auth check for every /api/cron/* route. Vercel sends
 * `Authorization: Bearer <CRON_SECRET>`. FAILS CLOSED: when
 * CRON_SECRET isn't set the route refuses to run, so an anonymous GET
 * can never trigger client email, listing lookups, or a bank sync.
 *
 * Returns the response to send back when the request must be refused,
 * or null when it may go ahead.
 */
export function cronAuthFailure(
  req: NextRequest,
  name: string,
): NextResponse | null {
  const expected = process.env.CRON_SECRET;
  if (!expected) {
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
