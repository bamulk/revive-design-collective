import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { isTeamRole } from "@/lib/permissions";
import { lookupProperty } from "@/lib/property-lookup";

/**
 * GET /api/property-lookup?address=...&city=...
 * Returns property details (sqft, beds, baths, photos) from Zillow: the
 * listing service is OpenWeb Ninja's "Real-Time Real-Estate Data" on
 * RapidAPI (src/lib/listing-service.ts; one call per lookup, from the
 * plan's monthly calls). `{ found: false }` when Zillow doesn't know the
 * address; `detailsAvailable: false` when it does but the details service
 * has nothing for the home (the Zillow link, city and ZIP still come back);
 * 503 when Zillow's search itself failed. `detailsError: true` (with no
 * details, or with details from public records): the details service
 * failed, rather than having nothing for the home.
 * `&facts=1`: for a home that isn't listed right now, take beds/baths/sqft
 * from Zillow's home facts (`detailsSource: "facts"`, no photo, status or
 * price); public records are then not asked. Without it such a home is
 * treated as having no details.
 * `&records=1`: when Zillow has no details, take beds/baths/sqft from
 * public records instead (`detailsSource: "records"`).
 * Both are asked for by the form because only a form that knows the
 * difference from listing details may have them: the previous version of
 * the form, still open on someone's phone after a deploy, would write them
 * over what was typed.
 * State is hardcoded to CA — no need to pass it.
 * Protected: team members only (401 with no session, 403 for any other
 * account).
 */
export async function GET(req: NextRequest) {
  // Team only. A portal client is signed in too (a session, but no
  // profiles row), and a lookup can spend a paid records request.
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const { data: me } = await supabase
    .from("profiles")
    .select("role")
    .eq("id", user.id)
    .maybeSingle();
  if (!isTeamRole(me?.role)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const address = req.nextUrl.searchParams.get("address")?.trim();
  const city = req.nextUrl.searchParams.get("city")?.trim() ?? "";

  if (!address) {
    return NextResponse.json(
      { error: "address is required" },
      { status: 400 },
    );
  }

  const records = req.nextUrl.searchParams.get("records") === "1";
  const facts = req.nextUrl.searchParams.get("facts") === "1";

  const result = await lookupProperty(address, city, { records, facts });
  // Zillow's search itself failed: a 503 so the form says "try again"
  // rather than "not found".
  return NextResponse.json(result, {
    status: !result.found && result.unavailable ? 503 : 200,
  });
}
