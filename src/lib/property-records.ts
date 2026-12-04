/**
 * Beds, baths and square footage from public property records (RentCast),
 * for homes Zillow has no listing details for.
 *
 * Most homes are entered here BEFORE they are listed, and the listing
 * details service (step 2 of src/lib/property-lookup.ts) has nothing for
 * those. County records do, so the form's lookup asks RentCast for the
 * home by address when the listing comes back empty.
 *
 * Rules:
 *   - Only { sqft, bedrooms, bathrooms, propertyType } ever leaves this
 *     file. A RentCast record also carries the owner's name and mailing
 *     address, tax bills, sale prices and history. None of that is stored,
 *     logged or returned: the four fields are picked one by one (the
 *     record itself is never passed on) and no response body is logged.
 *   - The key (RENTCAST_API_KEY) goes out in one request header and
 *     nowhere else: not in a URL, a log line or an error message. The
 *     request does not follow redirects, so the key is never passed on to
 *     another address either.
 *   - A record is only used when it is for the home that was asked about:
 *     the same house number, street, unit and ZIP (see sameHome). The
 *     street check is handed in by the caller; without it nothing is asked.
 *   - Requests cost money: 50 a month are free, more are billed to the
 *     owner's card. So every answer is remembered per home in
 *     property_record_lookups (migration 081): a record for 180 days,
 *     "no record" for 30. The form looks the same home up several times
 *     (each time the address or city field is left); only the first of
 *     those asks RentCast.
 *   - Spending guard: at most RENTCAST_MONTHLY_LIMIT (default 45) requests
 *     in any 31 days (no RentCast billing period is longer), counted from
 *     that same table. EVERY row in those 31 days counts, whatever
 *     RentCast answered. At the limit nothing is asked and nothing is
 *     written.
 *   - Fail closed: if the table can't be read or counted (an error, or no
 *     answer from the database within 4 seconds), nothing is asked. A
 *     request that could not be counted is never made. And when a row
 *     can't be saved (so a request went uncounted), this server stops
 *     asking for an hour.
 *   - A request RentCast refused or that never reached it (key not
 *     accepted, rate limit, RentCast down, a redirect, no connection made)
 *     is not an answer, so it is not remembered, and it leaves no row:
 *     RentCast bills only the requests it answers with a 200 (its "Billing
 *     and Pricing" page).
 *   - A request whose outcome is UNKNOWN is counted all the same: when
 *     this stopped waiting after 15 seconds, a 200 began and its body
 *     never arrived, or the connection broke off after it was open (see
 *     brokeOff), RentCast may still have answered, and billed. It leaves a
 *     counting row under "unanswered:<key>", which is never read back as
 *     an answer.
 *   - After either kind of failure this server leaves that home alone for
 *     10 minutes, so each time the address field is left does not send
 *     another request. (Kept in memory: a new server instance starts
 *     without it.)
 *   - NEVER throws. Without an answer the form's lookup carries on as it
 *     did before this existed.
 *
 * Not covered: a server stopped in the instant between RentCast's answer
 * and the row being written leaves that one request uncounted.
 */
import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";

const ENDPOINT = "https://api.rentcast.io/v1/properties";
/** Same as property-lookup.ts: every home here is in California. */
const STATE = "CA";
const TABLE = "property_record_lookups";

const DAY_MS = 24 * 60 * 60 * 1000;
/** A home's beds, baths and size rarely change. */
const FOUND_FOR_MS = 180 * DAY_MS;
/** Records do turn up for a home later (new builds), so ask again sooner. */
const NONE_FOR_MS = 30 * DAY_MS;
/** The spending guard's window. A RentCast billing period runs from the
 *  activation day of one month to the same day of the next, so it is never
 *  longer than this, and no period can hold more than the limit. */
const LIMIT_WINDOW_DAYS = 31;
const LIMIT_WINDOW_MS = LIMIT_WINDOW_DAYS * DAY_MS;
/** Under the 50 free requests a month, with room for two lookups of
 *  different homes passing the count at the same moment. */
const DEFAULT_MONTHLY_LIMIT = 45;
const TIMEOUT_MS = 15_000;
/** How long the database gets to answer one call. */
const DB_TIMEOUT_MS = 4_000;
const DB_NO_ANSWER = `no answer in ${DB_TIMEOUT_MS / 1000} s`;
/** After a row could not be saved, how long this server instance stops
 *  asking. */
const UNSAVED_PAUSE_MS = 60 * 60 * 1000;
/** After a request that failed, how long this server instance leaves that
 *  home alone. */
const FAILED_PAUSE_MS = 10 * 60 * 1000;
/** Key prefix of the rows that only count a request (no answer was seen).
 *  Answers are read by "zpid:..." alone, so these are never one. */
const UNANSWERED = "unanswered:";

export interface PropertyRecord {
  sqft: number | null;
  bedrooms: number | null;
  bathrooms: number | null;
  propertyType: string | null;
}

/** "none": no record for the home, or none with a usable number (also
 *  when the lookup is switched off or at its limit). "failed": no answer
 *  could be had this time. */
export type PropertyRecordAnswer = PropertyRecord | "none" | "failed";

/** The home to look up, as Zillow's search has it (from a ZillowMatch). */
export interface RecordsHome {
  zpid: number;
  /** House number, street name and unit, e.g. "6501 Stoneman Dr #4". */
  streetLine: string;
  /** The unit on its own, as Zillow writes it ("4", "APT 4"). */
  unit: string | null;
  city: string | null;
  zipCode: string | null;
  /** Whether a record's street name (its street line without the house
   *  number and unit) is this home's street. Made by property-lookup.ts
   *  (sameStreetAs), which holds the street-matching rules and which this
   *  file cannot import (it imports this one). Without it a record could
   *  not be checked, so nothing is asked. */
  isSameStreet: (recordStreet: string) => boolean;
}

type SavedRow = {
  found: boolean;
  sqft: number | string | null;
  bedrooms: number | string | null;
  bathrooms: number | string | null;
  property_type: string | null;
  created_at: string;
};

/** A row of the table as this file writes it. */
type NewRow = {
  lookup_key: string;
  /** What RentCast answered with; null when no answer was seen. */
  http_status: number | null;
  found: boolean;
  sqft: number | null;
  bedrooms: number | null;
  bathrooms: number | null;
  property_type: string | null;
};

/** A finite number in a believable range, or null. */
const within = (v: unknown, min: number, max: number): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? v : null;

/**
 * The four fields this app uses, each checked on its own. Anything
 * implausible (a 3 sq ft house, 250 bedrooms, text where a number goes)
 * is dropped rather than passed on to a form someone will save. So is a
 * zero: in public records 0 bedrooms or bathrooms usually means "not
 * known", and it would be typed into the form as "0".
 */
function pickFields(rec: Record<string, unknown>): PropertyRecord {
  const sqft = within(rec.squareFootage, 100, 50_000);
  const bedrooms = within(rec.bedrooms, 1, 20);
  const bathrooms = within(rec.bathrooms, 0.5, 20);
  const type = typeof rec.propertyType === "string" ? rec.propertyType.trim() : "";
  return {
    sqft: sqft === null ? null : Math.round(sqft),
    bedrooms: bedrooms !== null && Number.isInteger(bedrooms) ? bedrooms : null,
    // Halves and quarters are real ("2.5", "1.75").
    bathrooms: bathrooms === null ? null : Math.round(bathrooms * 100) / 100,
    propertyType: type && type.length <= 40 ? type : null,
  };
}

const hasNumbers = (r: PropertyRecord) =>
  r.sqft !== null || r.bedrooms !== null || r.bathrooms !== null;

const words = (s: unknown): string[] =>
  typeof s === "string" ? s.trim().toLowerCase().split(/\s+/).filter(Boolean) : [];

const FRACTION = /^\d+\/\d+$/;

/** "Apt 4", "#4", "Unit B-2" → "4", "4", "b2". */
const unitValue = (s: unknown): string =>
  typeof s === "string"
    ? s
        .trim()
        .toLowerCase()
        .replace(/^(?:apt|apartment|unit|ste|suite|spc|sp|space|lot|trlr|no)\b\.?/, "")
        .replace(/[^a-z0-9]/g, "")
    : "";

/** A unit written at the end of a street name ("stoneman dr apt 4",
 *  "stoneman dr #b2"): [1] the street, [2] the unit. The unit has a digit
 *  or is a single letter, so "old lot rd" stays a street. */
const UNIT_AT_END =
  /^(.*\S)\s+((?:(?:apt|apartment|unit|ste|suite|spc|sp|space|lot|trlr)\b\.?\s*#?|#)\s*(?:[a-z]?-?\d[a-z0-9-]*|[a-z](?:-?\d+)?))$/;

/**
 * Whether a record is for the home that was asked about: the same house
 * number (a different number is always a different house), the same
 * street, the same unit or none on both sides, and the same ZIP when both
 * are known. RentCast finds the address itself, so this is the check that
 * it did not settle on a neighbour, or on the same number one street over.
 */
function sameHome(rec: Record<string, unknown>, home: RecordsHome): boolean {
  const asked = words(home.streetLine);
  // The street line only: formattedAddress is "Street, Unit, City, State Zip".
  const line =
    typeof rec.addressLine1 === "string"
      ? rec.addressLine1
      : typeof rec.formattedAddress === "string"
        ? rec.formattedAddress
        : "";
  const got = words(line.split(",")[0]);
  if (!asked.length || !got.length || asked[0] !== got[0]) return false;
  // "2215 1/2 K St" is the home behind 2215 K St, not the same one.
  const half = (w: string[]) => (FRACTION.test(w[1] ?? "") ? w[1] : "");
  if (half(asked) !== half(got)) return false;
  // The street: the record's line without the house number, the fraction
  // and a unit written on the same line. "12417 Alta Vista Ct" is not
  // "12417 Alta Mesa Dr".
  const rest = got.slice(half(got) ? 2 : 1).join(" ");
  const withUnit = rest.match(UNIT_AT_END);
  let streetOk = false;
  try {
    streetOk = home.isSameStreet(withUnit ? withUnit[1] : rest) === true;
  } catch {
    // A check that cannot be made is a record that cannot be used.
  }
  if (!streetOk) return false;
  const unit = unitValue(rec.addressLine2) || unitValue(withUnit?.[2]);
  if (unit !== unitValue(home.unit)) return false;
  const zip = typeof rec.zipCode === "string" ? rec.zipCode.trim().slice(0, 5) : "";
  const askedZip = (home.zipCode ?? "").trim().slice(0, 5);
  return !zip || !askedZip || zip === askedZip;
}

/** "12417 Alta Mesa Dr, Auburn, CA, 95603": Zillow's spelling of the home,
 *  not what was typed. Null when there is no city or ZIP to place it. */
function addressFor(home: RecordsHome): string | null {
  const street = home.streetLine.replace(/[\s,]+/g, " ").trim();
  const city = (home.city ?? "").trim();
  const zip = (home.zipCode ?? "").trim();
  if (!street || (!city && !zip)) return null;
  return [street, city, STATE, zip].filter(Boolean).join(", ");
}

/**
 * Only ever the KIND of error ("TimeoutError", "TypeError"), never its
 * message: a message can quote what failed, and that may be the key (an
 * unusable header value) or a piece of a record (unreadable JSON).
 */
function errorKind(err: unknown): string {
  const name = (err as { name?: unknown } | null)?.name;
  return typeof name === "string" && /^[A-Za-z]{1,40}$/.test(name) ? name : "Error";
}

/**
 * What made fetch fail, as Node reports it in the error's cause
 * ("ECONNRESET", "UND_ERR_SOCKET"), and only when it is such a plain token:
 * like errorKind, never a message.
 */
function causeCode(err: unknown): string {
  const code = (err as { cause?: { code?: unknown } | null } | null)?.cause?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,40}$/.test(code) ? code : "";
}

/**
 * Whether a failed request broke off on a connection that was already
 * open: the other side closed it (UND_ERR_SOCKET), reset it (ECONNRESET)
 * or sent something that is not an answer (HPE_...). The request may have
 * arrived, and been answered, before that. Everything else (refused, name
 * not found, no route, an unusable key) never left this server. A
 * connection cut while it was still being set up (during the TLS
 * handshake) reports ECONNRESET too, so that case is counted as well
 * though nothing was sent: the cautious side.
 */
const brokeOff = (code: string) =>
  code === "UND_ERR_SOCKET" || code === "ECONNRESET" || code.startsWith("HPE_");

function discard(res: Response) {
  res.body?.cancel().catch(() => {});
}

/** What one request to RentCast came to. */
type Asked =
  /** RentCast answered: a record, or none for this home (`status` is what
   *  it answered with: a 200, or the 400 / 404 that mean "no such home"). */
  | { answer: PropertyRecord | "none"; status: number }
  /** RentCast refused, or was not reached. Not billed. */
  | "failed"
  /** No answer was seen, but RentCast may have given one (and billed it):
   *  a 200 had begun and then broke off, this stopped waiting, or the
   *  connection broke off after it was open, before any answer. */
  | "unanswered";

/** One request to RentCast. Never logs or returns the response body. */
async function askRentCast(home: RecordsHome, address: string, apiKey: string): Promise<Asked> {
  const url = new URL(ENDPOINT);
  url.searchParams.set("address", address);

  let text: string;
  let status = 0;
  let answering = false;
  try {
    const res = await fetch(url.toString(), {
      headers: { Accept: "application/json", "X-Api-Key": apiKey },
      // Never follow a redirect: the key would go along to wherever it
      // leads, and what answers there would be taken for RentCast's
      // record. A 3xx is refused like any other status below.
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    // 400: RentCast can't place the address. 404: it has no record there.
    if (res.status === 400 || res.status === 404) {
      discard(res);
      return { answer: "none", status: res.status };
    }
    if (!res.ok) {
      discard(res);
      const why =
        res.status === 401 || res.status === 403
          ? " (the key was not accepted)"
          : res.status === 429
            ? " (too many requests)"
            : "";
      console.error(`[property-records] zpid=${home.zpid}: RentCast answered ${res.status}${why}`);
      return "failed";
    }
    status = res.status;
    answering = true;
    text = await res.text();
  } catch (err) {
    const kind = errorKind(err);
    const code = causeCode(err);
    console.error(
      `[property-records] zpid=${home.zpid}: request failed (${kind}${code ? `, ${code}` : ""})`,
    );
    return answering || kind === "TimeoutError" || brokeOff(code) ? "unanswered" : "failed";
  }

  // From here RentCast has answered with a 200, which is a billed request:
  // whatever is in it, the answer is final (and gets counted).
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    console.error(`[property-records] zpid=${home.zpid}: the answer was not readable`);
    return { answer: "none", status };
  }
  const records: unknown[] = Array.isArray(body) ? body : [body];
  let refused = 0;
  for (const entry of records) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    if (!sameHome(rec, home)) {
      if (typeof rec.addressLine1 === "string" || typeof rec.formattedAddress === "string") refused++;
      continue;
    }
    const picked = pickFields(rec);
    return { answer: hasNumbers(picked) ? picked : "none", status };
  }
  // Worth a line (the zpid only, never the address): if this shows up for
  // a home that does have a record, the two sources write its street, unit
  // or ZIP differently.
  if (refused > 0) {
    console.warn(
      `[property-records] zpid=${home.zpid}: RentCast returned ${refused} record(s), none of them for this home: not used`,
    );
  }
  return { answer: "none", status };
}

/** RENTCAST_MONTHLY_LIMIT as a whole number (0 switches lookups off);
 *  anything else is the default. */
function monthlyLimit(): number {
  const raw = (process.env.RENTCAST_MONTHLY_LIMIT ?? "").trim();
  return /^\d{1,9}$/.test(raw) ? Number(raw) : DEFAULT_MONTHLY_LIMIT;
}

const fromSaved = (row: SavedRow): PropertyRecord => {
  const num = (v: number | string | null) =>
    typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return pickFields({
    squareFootage: num(row.sqft),
    bedrooms: num(row.bedrooms),
    bathrooms: num(row.bathrooms),
    propertyType: row.property_type,
  });
};

/**
 * What the database answered, or null when it did not answer within
 * DB_TIMEOUT_MS (the admin client sets no time limit of its own). Without
 * this a stalled database would hang the form's lookup, and every later
 * lookup of that home with it (they join the one under way).
 */
async function inTime<T>(query: PromiseLike<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooLate = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), DB_TIMEOUT_MS);
  });
  try {
    return await Promise.race([query, tooLate]);
  } finally {
    clearTimeout(timer);
  }
}

/** When a row last could not be saved (see UNSAVED_PAUSE_MS). */
let unsavedAt = 0;
/** When a request for a home last failed, by home (see FAILED_PAUSE_MS). */
const failedAt = new Map<string, number>();

/**
 * Adds one row: one request made. When it cannot be written (an error, or
 * no answer from the database in time) that request went uncounted, so
 * this server instance stops asking for a while. Returns whether it was
 * saved.
 */
async function saveRow(
  admin: ReturnType<typeof createAdminClient>,
  key: string,
  row: NewRow,
  what: string,
): Promise<boolean> {
  let why: string;
  try {
    const saved = await inTime(admin.from(TABLE).insert(row));
    if (saved && !saved.error) return true;
    why = saved ? (saved.error?.message ?? "no reason given") : DB_NO_ANSWER;
  } catch (err) {
    why = errorKind(err);
  }
  unsavedAt = Date.now();
  console.error(
    `[property-records] ${key}: ${what} could not be saved (${why}), so this request is not counted`,
  );
  return false;
}

/** Notes that a request for this home just failed, and forgets the homes
 *  whose pause is over. */
function pauseHome(key: string) {
  const now = Date.now();
  for (const [k, at] of failedAt) {
    if (now - at >= FAILED_PAUSE_MS) failedAt.delete(k);
  }
  failedAt.set(key, now);
}

async function lookupOnce(home: RecordsHome, key: string): Promise<PropertyRecordAnswer> {
  const apiKey = (process.env.RENTCAST_API_KEY ?? "").trim();
  if (!apiKey) {
    console.warn("[property-records] RENTCAST_API_KEY is not set: public records are not looked up");
    return "none";
  }
  const address = addressFor(home);
  if (!address) return "none";

  const admin = createAdminClient();
  const now = Date.now();

  // The remembered answer is the newest row for this home.
  const read = await inTime(
    admin
      .from(TABLE)
      .select("found, sqft, bedrooms, bathrooms, property_type, created_at")
      .eq("lookup_key", key)
      .order("created_at", { ascending: false })
      .limit(1),
  );
  if (!read || read.error || !Array.isArray(read.data)) {
    const why = !read ? DB_NO_ANSWER : (read.error?.message ?? "no rows returned");
    console.error(`[property-records] can't read ${TABLE} (${why}): not asking RentCast`);
    return "failed";
  }
  const saved = (read.data as SavedRow[])[0];
  if (saved) {
    const age = now - Date.parse(saved.created_at);
    if (saved.found && age < FOUND_FOR_MS) {
      const record = fromSaved(saved);
      return hasNumbers(record) ? record : "none";
    }
    if (!saved.found && age < NONE_FOR_MS) return "none";
  }

  // A request for this home failed a few minutes ago: leave it alone, so
  // each time the address field is left does not send another one.
  const failed = failedAt.get(key);
  if (failed !== undefined) {
    if (now - failed < FAILED_PAUSE_MS) return "failed";
    failedAt.delete(key);
  }

  // A row this instance could not save was a request it could not count
  // either. Stop asking for a while rather than keep spending blind.
  if (now - unsavedAt < UNSAVED_PAUSE_MS) {
    console.warn("[property-records] a request could not be saved earlier: not asking RentCast for now");
    return "failed";
  }

  // Spending guard: every row is one request made, and every row counts.
  const limit = monthlyLimit();
  const counted = await inTime(
    admin
      .from(TABLE)
      .select("id", { count: "exact", head: true })
      .gte("created_at", new Date(now - LIMIT_WINDOW_MS).toISOString()),
  );
  const count = counted?.count;
  // Anything but a real count (an error, no answer, null, NaN) is no
  // count: a request that cannot be counted is not made.
  if (!counted || counted.error || typeof count !== "number" || !Number.isInteger(count) || count < 0) {
    const why = !counted ? DB_NO_ANSWER : counted.error?.message || "no count returned";
    console.error(`[property-records] can't count ${TABLE} (${why}): not asking RentCast`);
    return "failed";
  }
  if (count >= limit) {
    console.warn(
      `[property-records] ${count} requests in the last ${LIMIT_WINDOW_DAYS} days (limit ${limit}): not asking RentCast`,
    );
    return "none";
  }

  const asked = await askRentCast(home, address, apiKey);
  const nth = `request ${count + 1} of ${limit} in ${LIMIT_WINDOW_DAYS} days`;
  if (asked === "failed" || asked === "unanswered") {
    pauseHome(key);
    if (asked === "unanswered") {
      // RentCast may have answered (and billed) unseen, so the request is
      // counted: a row under a key that is never read back as an answer.
      const row: NewRow = {
        lookup_key: `${UNANSWERED}${key}`,
        http_status: null,
        found: false,
        sqft: null,
        bedrooms: null,
        bathrooms: null,
        property_type: null,
      };
      if (await saveRow(admin, key, row, "the unanswered request")) {
        console.warn(`[property-records] ${key}: no answer seen from RentCast, counted all the same (${nth})`);
      }
    }
    return "failed";
  }

  const record = asked.answer === "none" ? null : asked.answer;
  await saveRow(
    admin,
    key,
    {
      lookup_key: key,
      http_status: asked.status,
      found: record !== null,
      sqft: record?.sqft ?? null,
      bedrooms: record?.bedrooms ?? null,
      bathrooms: record?.bathrooms ?? null,
      property_type: record?.propertyType ?? null,
    },
    "the answer",
  );
  const outcome = record
    ? "record found"
    : asked.status === 200
      ? "no record"
      : `it answered ${asked.status}: no record`;
  console.log(`[property-records] ${key}: asked RentCast (${nth}), ${outcome}`);
  return asked.answer;
}

/** Lookups under way, by home: two that arrive together share one request. */
const inFlight = new Map<string, Promise<PropertyRecordAnswer>>();

/**
 * Beds, baths, square footage and home type for a home from public
 * records: the remembered answer when there is a fresh one, otherwise one
 * request to RentCast (see the rules at the top of this file).
 */
export function lookupPropertyRecord(home: RecordsHome): Promise<PropertyRecordAnswer> {
  // No street check: a record could not be told from the one for the same
  // house number a street over, so nothing is asked.
  if (
    !home?.zpid ||
    typeof home.streetLine !== "string" ||
    typeof home.isSameStreet !== "function"
  ) {
    return Promise.resolve("failed");
  }
  const key = `zpid:${home.zpid}`;
  const running = inFlight.get(key);
  if (running) return running;

  const lookup = lookupOnce(home, key)
    .catch((err): PropertyRecordAnswer => {
      console.error(`[property-records] ${key}: lookup failed (${errorKind(err)})`);
      return "failed";
    })
    .finally(() => inFlight.delete(key));
  inFlight.set(key, lookup);
  return lookup;
}
