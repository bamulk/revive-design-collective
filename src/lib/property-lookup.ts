/**
 * Property data lookup using:
 *   1. Zillow free autocomplete → match the address to a zpid + build its
 *      Zillow URL (also gives the city / ZIP)
 *   2. The Zillow listing service (src/lib/listing-service.ts: OpenWeb
 *      Ninja's "Real-Time Real-Estate Data" on RapidAPI, /property-details
 *      by zpid) → beds/baths/sqft, plus the photo, status and price of a
 *      listed home
 *   3. Public property records (src/lib/property-records.ts) → beds/baths/
 *      sqft, only when step 2 has none, only for the form's lookup, and
 *      only when step 1's match is certain (not a best guess)
 *
 * Most houses are entered here BEFORE they hit the market. Step 2 answers
 * for those too, with Zillow's home facts for a home that isn't listed:
 * the form takes them like public records (only into empty fields, as they
 * can be out of date), and the records are not asked. When step 2 has no
 * beds/baths/sqft for the home, or fails, the form's lookup asks the public
 * records for that home instead (step 3). When they have nothing either
 * (or were not asked), it reports the home as found WITHOUT details: the
 * form keeps the Zillow link (which the pending-listing check needs)
 * and fills the city, and only beds/baths/sqft are left to type in.
 *
 * Every step-2 call counts against the listing service plan's monthly calls
 * (10,000 on the Pro plan since 10/23/26; 100 on the free plan), shared
 * with the daily Zillow listing check (src/lib/listing-check.ts, about one
 * call per staged home a day).
 *
 * Hardcoded for California (Sacramento area).
 */
import { lookupPropertyRecord } from "@/lib/property-records";
import {
  LISTING_SERVICE_HOST,
  NOT_FOUND_TEXT,
  mapListing,
  propertyDetailsUrl,
  quotaRemaining,
  quotaResetSeconds,
  type ListingDetails,
} from "@/lib/listing-service";

const STATE = "CA";

export interface PropertyData {
  sqft: number | null;
  bedrooms: number | null;
  bathrooms: number | null;
  photos: string[];
  propertyType: string | null;
  price: number | null;
  status: string | null;
  zillowUrl: string | null;
  /** City resolved by the Zillow autocomplete (used to auto-fill the form). */
  city: string | null;
  /** ZIP resolved alongside city. */
  zipCode: string | null;
}

export type LookupResult =
  /** unavailable: Zillow's search itself failed (timeout / blocked), so
   *  "not found" would be a guess — the form says "try again" instead. */
  | { found: false; unavailable?: true }
  /** detailsAvailable=false: Zillow knows the address, but the details
   *  service had nothing for it, and the public records had nothing
   *  either or were not asked — only the link/city/ZIP are set.
   *  detailsError: the details service failed (key, quota, timeout, the
   *  service down), rather than the normal "no data for this home". Comes
   *  with detailsAvailable=false, or with detailsSource "records" (the
   *  records filled in because the listing service failed).
   *  detailsSource (only with details): "listing" = the Zillow listing of
   *  a home on the market; "facts" = Zillow's home facts for a home that
   *  isn't listed right now (off market, sold); "records" = public
   *  records. Facts and records can be out of date (a remodel), so the
   *  form only fills empty fields from them. */
  | ({
      found: true;
      detailsAvailable: boolean;
      detailsError?: true;
      detailsSource?: "listing" | "facts" | "records";
    } & PropertyData);

export interface ZillowMatch {
  zpid: number;
  url: string;
  /** The street line as Zillow has it: house number, street name and
   *  unit ("6501 Stoneman Dr #4"). The public-records lookup asks for the
   *  home by this, not by what was typed. */
  streetLine: string;
  /** The street on its own ("Stoneman Dr"), to check that a public
   *  record is for this street (see sameStreetAs). */
  streetName: string;
  /** The unit on its own, as Zillow writes it; null for a house. */
  unit: string | null;
  city: string | null;
  zipCode: string | null;
}

type AutocompleteMeta = {
  zpid?: number;
  streetNumber?: string;
  streetName?: string;
  unitNumber?: string;
  city?: string;
  state?: string;
  zipCode?: string;
};

const norm = (s: string | null | undefined) =>
  (s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** One spelling per word, applied to EVERY word on both sides, so
 *  "Highway 50" = "Hwy 50", "Sandpiper Point" = "Sandpiper Pt",
 *  "North Main Street" = "N Main St". */
const ABBR: Record<string, string> = {
  street: "st", avenue: "ave", av: "ave", drive: "dr", boulevard: "blvd",
  road: "rd", lane: "ln", court: "ct", circle: "cir", place: "pl",
  parkway: "pkwy", terrace: "ter", trail: "trl", highway: "hwy",
  square: "sq", point: "pt", crossing: "xing", crescent: "cres",
  meadow: "mdw", meadows: "mdws", heights: "hts", landing: "lndg",
  cove: "cv", bend: "bnd", alley: "aly", expressway: "expy",
  freeway: "fwy", route: "rte", ridge: "rdg", glen: "gln", grove: "grv",
  hollow: "holw", knoll: "knl", valley: "vly", vista: "vis",
  commons: "cmns", junction: "jct", mount: "mt", mountain: "mtn",
  canyon: "cyn", creek: "crk", estates: "ests", gardens: "gdns",
  garden: "gdn", harbor: "hbr", plaza: "plz", ranch: "rnch",
  north: "n", south: "s", east: "e", west: "w", northeast: "ne",
  northwest: "nw", southeast: "se", southwest: "sw", saint: "st",
  first: "1st", second: "2nd", third: "3rd", fourth: "4th", fifth: "5th",
  sixth: "6th", seventh: "7th", eighth: "8th", ninth: "9th", tenth: "10th",
  eleventh: "11th", twelfth: "12th", thirteenth: "13th",
  fourteenth: "14th", fifteenth: "15th", sixteenth: "16th",
  seventeenth: "17th", eighteenth: "18th", nineteenth: "19th",
  twentieth: "20th",
};
/** Street types a person may leave off ("375 Linden" for Linden Ave). */
const SUFFIXES = new Set([
  "st", "ave", "dr", "blvd", "rd", "ln", "ct", "cir", "pl", "way", "pkwy",
  "ter", "trl", "hwy", "loop", "sq", "pt", "xing", "cres", "cv", "bnd",
  "aly", "expy", "fwy", "run", "path", "walk", "row",
]);
const DIRECTIONS = new Set(["n", "s", "e", "w", "ne", "nw", "se", "sw"]);
/** Leading words a person may leave off ("Hwy 50" for US Hwy 50). */
const LEADING = new Set([...DIRECTIONS, "us", "state", "sr"]);

const canon = (s: string | null | undefined): string[] =>
  norm(s).split(" ").filter(Boolean).map((t) => ABBR[t] ?? t);

/** `long` with a leading direction/US, a trailing direction and/or its
 *  street type left off — never leaving only those words behind. */
function shortenings(long: string[]): string[][] {
  const out: string[][] = [];
  for (const lead of [0, 1]) {
    for (const post of [0, 1]) {
      for (const suf of [0, 1]) {
        if (!lead && !post && !suf) continue;
        const t = [...long];
        if (lead && !(t.length > 1 && LEADING.has(t[0]) && t.shift())) continue;
        if (post && !(t.length > 1 && DIRECTIONS.has(t[t.length - 1]) && t.pop())) continue;
        if (suf && !(t.length > 1 && SUFFIXES.has(t[t.length - 1]) && t.pop())) continue;
        if (t.some((w) => !SUFFIXES.has(w) && !LEADING.has(w))) out.push(t);
      }
    }
  }
  return out;
}

const eq = (a: string[], b: string[]) =>
  a.length === b.length && a.every((w, i) => w === b[i]);

/** Same street: equal word for word, or one side is the other with a
 *  direction / street type left off. Words are only ever dropped from ONE
 *  side, so "Del Paso Rd" never matches "Del Paso Blvd". */
function sameStreet(a: string[], b: string[]): boolean {
  if (!a.length || !b.length) return false;
  return eq(a, b) || shortenings(a).some((v) => eq(v, b)) || shortenings(b).some((v) => eq(v, a));
}

/** A house-number fraction in front of a street name ("1/2 K St"). */
const LEADING_FRACTION = /^\s*\d+\/\d+\s+/;

/**
 * A check that a street name from another source (a public record) is
 * `streetName`: sameStreet ("Alta Mesa Drive" = "Alta Mesa Dr", "N Main
 * St" = "Main St"), or the same letters spaced differently ("Mc Kinley
 * Ave" = "McKinley Ave"). No typo allowance: neither side was typed by a
 * person. Handed to the public-records lookup, which cannot import this
 * file (this file imports it).
 */
export function sameStreetAs(streetName: string): (other: string) => boolean {
  const asked = canon(streetName.replace(LEADING_FRACTION, ""));
  return (other) => {
    const got = canon(String(other ?? "").replace(LEADING_FRACTION, ""));
    return sameStreet(asked, got) || (asked.length > 0 && asked.join("") === got.join(""));
  };
}

/** Levenshtein distance, for typo-tolerant street names (short strings). */
function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    prev = cur;
  }
  return prev[b.length];
}

/** Two DIFFERENT street types, or directions in the same place, =
 *  different streets ("Oak Ct"/"Oak St", "N Main"/"S Main"). */
function conflicting(a: string[], b: string[]): boolean {
  const la = a[a.length - 1], lb = b[b.length - 1];
  if (SUFFIXES.has(la) && SUFFIXES.has(lb) && la !== lb) return true;
  if (DIRECTIONS.has(la) && DIRECTIONS.has(lb) && la !== lb) return true;
  return DIRECTIONS.has(a[0]) && DIRECTIONS.has(b[0]) && a[0] !== b[0];
}

/** sameStreet, but forgiving a small typo ("Stonemn Dr" → Stoneman Dr).
 *  Only used where staff see the result. */
function similarStreet(a: string[], b: string[]): boolean {
  if (sameStreet(a, b)) return true;
  // Checked on the full names first: dropping "N" from one side must not
  // let "N Main St" pass as a two-letter typo of "S Main St".
  if (!a.length || !b.length || conflicting(a, b)) return false;
  const pairs: [string[], string[]][] = [
    [a, b],
    ...shortenings(b).map((v): [string[], string[]] => [a, v]),
    ...shortenings(a).map((v): [string[], string[]] => [v, b]),
  ];
  return pairs.some(([x, y]) => {
    if (!x.length || !y.length || conflicting(x, y)) return false;
    const sx = x.join(" "), sy = y.join(" ");
    return Math.min(sx.length, sy.length) >= 5 && editDistance(sx, sy) <= 2;
  });
}

const UNIT_WORD =
  "\\b(?:apt|apartment|unit|ste|suite|spc|sp|space|lot|trlr)\\b\\.?\\s*#?|#";
/** A unit value has a digit, or is a single letter with an optional
 *  number ("A", "A-1"); "Lot Rd" is a street, not lot "Rd". */
const UNIT_VALUE = "([a-z]?-?\\d[a-z0-9-]*|[a-z](?:-?\\d+)?)";
const UNIT_AT_END = new RegExp(`(?:${UNIT_WORD})\\s*${UNIT_VALUE}\\s*$`, "i");
const UNIT_ALONE = new RegExp(`^(?:${UNIT_WORD})\\s*${UNIT_VALUE}$`, "i");
/** The designator in front of a unit as Zillow writes it ("APT 4", "# B2"). */
const UNIT_PREFIX = new RegExp(`^\\s*(?:${UNIT_WORD})\\s*`, "i");

const houseNumber = (s: string | null | undefined) =>
  (s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * "6501 Stoneman Dr #4" → { number: "6501", street: [stoneman, dr], unit: "4" }.
 * Copes with a pasted full address ("6501 Stoneman Dr, North Highlands,
 * CA 95660"): only the part before the first comma is the street, a unit
 * may follow a comma, and a trailing state/ZIP or city is dropped.
 */
function parseTypedAddress(address: string, city: string) {
  const parts = address.split(",").map((p) => p.trim()).filter(Boolean);
  let unit: string | null = null;
  for (const p of parts.slice(1)) {
    const u = p.match(UNIT_ALONE);
    if (u) {
      unit = houseNumber(u[1]);
      break;
    }
  }
  const head = parts[0] ?? "";
  // "2215 1/2 K St": the fraction is part of the house number (a rear
  // home, not the front one).
  const m = head.match(/^(\d+(?:-?[a-z])?)(?:\s+(\d+\/\d+))?\s+(.*)$/i);
  let rest = (m ? m[3] : head).trim();
  // A unit designator only counts AFTER the street's first word, so
  // "123 Suite Ave" stays a street.
  const firstSpace = rest.indexOf(" ");
  if (!unit && firstSpace > 0) {
    const tail = rest.slice(firstSpace);
    const u = tail.match(UNIT_AT_END);
    if (u) {
      unit = houseNumber(u[1]);
      rest = rest.slice(0, firstSpace) + tail.slice(0, u.index);
    }
  }
  const street = canon(rest);
  while (street.length > 1 && /^(\d{5}(\d{4})?|ca|california)$/.test(street[street.length - 1])) {
    street.pop();
  }
  return {
    /** Street line only (no city/state), for the statewide search. */
    head: unit && !UNIT_AT_END.test(head) ? `${head} #${unit}` : head,
    number: m ? houseNumber(m[1] + (m[2] ?? "")) : null,
    street: dropTrailing(street, canon(city)),
    unit,
  };
}

/** `street` without a trailing `city` ("stoneman dr north highlands"). */
function dropTrailing(street: string[], city: string[]): string[] {
  if (!city.length || street.length <= city.length) return street;
  const tail = street.slice(street.length - city.length);
  return eq(tail, city) ? street.slice(0, street.length - city.length) : street;
}

function homedetailsUrl(meta: AutocompleteMeta): string {
  return (
    `https://www.zillow.com/homedetails/` +
    `${meta.streetNumber}-${meta.streetName?.replace(/\s+/g, "-")}-` +
    `${meta.city?.replace(/\s+/g, "-")}-${meta.state}-${meta.zipCode}/` +
    `${meta.zpid}_zpid/`
  );
}

/** Autocomplete candidates in CA, or null when the search itself failed. */
async function fetchCandidates(query: string): Promise<AutocompleteMeta[] | null> {
  const url = new URL(
    "https://www.zillowstatic.com/autocomplete/v3/suggestions",
  );
  url.searchParams.set("q", query);
  url.searchParams.set("resultTypes", "allAddress");
  try {
    const res = await fetch(url.toString(), {
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) {
      console.error(`[property-lookup] autocomplete ${res.status}`);
      return null;
    }
    const json = await res.json();
    const results: { metaData?: AutocompleteMeta }[] = Array.isArray(json?.results)
      ? json.results
      : [];
    return results
      .map((r) => r?.metaData)
      .filter(
        (m): m is AutocompleteMeta =>
          !!m?.zpid &&
          !!m.streetNumber &&
          !!m.streetName &&
          m.state?.toUpperCase() === STATE,
      );
  } catch (err) {
    console.error("[property-lookup] autocomplete error:", err);
    return null;
  }
}

function toMatch(meta: AutocompleteMeta): ZillowMatch {
  const unit = String(meta.unitNumber ?? "").trim() || null;
  // A bare unit ("4", "B2") gets a "#"; "APT 4" or "#4" is kept as it is.
  const unitPart = unit && !/^(?:#|[a-z]{2,}\b)/i.test(unit) ? `#${unit}` : unit;
  return {
    zpid: meta.zpid!,
    url: homedetailsUrl(meta),
    streetLine: [meta.streetNumber, meta.streetName, unitPart]
      .filter(Boolean)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim(),
    streetName: String(meta.streetName ?? "").trim(),
    unit,
    city: meta.city ?? null,
    zipCode: meta.zipCode ?? null,
  };
}

/** The one home in `list`, or null when it's empty or ambiguous. */
function onlyOne(list: AutocompleteMeta[]): AutocompleteMeta | null {
  return new Set(list.map((m) => m.zpid)).size === 1 ? list[0] : null;
}

/**
 * How sure a match has to be:
 *  - "interactive": the new/edit form, where staff see the result (city
 *    fill-in, photo, Zillow link). Same house number and street (a small
 *    typo in the street name is forgiven); the best of those wins.
 *  - "confident": saving a link right after staff saved the address,
 *    with nobody looking. Needs the same house number, street and unit,
 *    and exactly one such home (in the typed city; with no city typed, or
 *    none found there, in California).
 *  - "strict": the listing check's link backstop on older rows —
 *    "confident" plus the typed city must be Zillow's city (no search
 *    without the city).
 */
export type MatchMode = "interactive" | "confident" | "strict";

/**
 * certain: the match is not just the best guess but the ONE home with the
 * typed house number, street and unit (what "confident" asks for). Worked
 * out for the form's lookup ("interactive"), the only one that reads it:
 * it spends a paid records request on a certain match and on nothing else.
 */
async function resolveDetailed(
  address: string,
  city: string,
  mode: MatchMode,
): Promise<{ match: ZillowMatch | null; failed: boolean; certain?: boolean }> {
  const typed = parseTypedAddress(address, city);
  const typedCity = norm(city);
  const sure = mode !== "interactive";
  if (sure && (!typed.number || !typed.street.length)) return { match: null, failed: false };
  if (mode === "strict" && !typedCity) return { match: null, failed: false };

  const candidates = await fetchCandidates([address, city, STATE].filter(Boolean).join(" "));
  if (candidates === null) return { match: null, failed: true };

  const numberOk = (m: AutocompleteMeta) =>
    !typed.number || houseNumber(m.streetNumber) === typed.number;
  // The typed street may still end in THIS candidate's city ("6501
  // Stoneman Dr North Highlands" typed with no comma).
  const typedStreetFor = (m: AutocompleteMeta) => dropTrailing(typed.street, canon(m.city));
  const streetOk = (m: AutocompleteMeta) => sameStreet(typedStreetFor(m), canon(m.streetName));
  const unitOk = (m: AutocompleteMeta) => {
    const u = houseNumber(m.unitNumber) || null;
    return typed.unit ? u === typed.unit : !u;
  };
  const cityOk = (m: AutocompleteMeta) => !!typedCity && norm(m.city) === typedCity;

  if (sure) {
    const exact = candidates.filter((m) => numberOk(m) && streetOk(m) && unitOk(m));
    // No city typed: that search was already statewide.
    if (!typedCity) {
      const one = onlyOne(exact);
      return { match: one ? toMatch(one) : null, failed: false };
    }
    const inCity = onlyOne(exact.filter(cityOk));
    if (inCity) return { match: toMatch(inCity), failed: false };
    // Several homes fit in the typed city: never guess.
    if (exact.some(cityOk) || mode === "strict") return { match: null, failed: false };
  } else {
    // A different house number is always a different house, and so is a
    // different street (a small typo aside). Among the rest: the exact
    // street, then the city, then the unit.
    let best: { meta: AutocompleteMeta; score: number } | null = null;
    for (const m of candidates) {
      if (!numberOk(m)) continue;
      if (typed.street.length && !similarStreet(typedStreetFor(m), canon(m.streetName))) continue;
      const score = (streetOk(m) ? 8 : 0) + (cityOk(m) ? 4 : 0) + (unitOk(m) ? 2 : 0);
      if (!best || score > best.score) best = { meta: m, score };
    }
    if (best) {
      // certain: the ONLY home with the typed house number, street (no
      // typo) and unit: in the typed city, or in this statewide search
      // when no city was typed. The form looks an address up before the
      // city is typed, and "2215 K St" exists in several cities: the best
      // guess is good enough to show, not to spend a records request on.
      // Zillow may spell the unit out ("APT 4" for a typed "#4").
      const sameUnit = (m: AutocompleteMeta) => {
        const u = houseNumber(String(m.unitNumber ?? "").replace(UNIT_PREFIX, "")) || null;
        return typed.unit ? u === typed.unit : !u;
      };
      const exact = candidates.filter((m) => numberOk(m) && streetOk(m) && sameUnit(m));
      const certain =
        !!typed.number &&
        typed.street.length > 0 &&
        onlyOne(typedCity ? exact.filter(cityOk) : exact)?.zpid === best.meta.zpid;
      return { match: toMatch(best.meta), failed: false, certain };
    }
  }

  // Zillow files many homes under their postal city (North Highlands,
  // Loomis…) and finds NOTHING when the nearby big city is typed instead
  // ("6501 Stoneman Dr Sacramento"). Search again without the city and
  // take the result only if exactly one California home has that house
  // number, street and unit.
  if (!typedCity || !typed.number || !typed.street.length) return { match: null, failed: false };
  const wider = await fetchCandidates(`${typed.head} ${STATE}`);
  if (wider === null) return { match: null, failed: true };
  const one = onlyOne(wider.filter((m) => numberOk(m) && streetOk(m) && unitOk(m)));
  // Exactly one California home fits, so this match is certain too.
  return { match: one ? toMatch(one) : null, failed: false, certain: !!one };
}

/**
 * Match an address to a Zillow home via the free autocomplete (public
 * endpoint, no key). Null when there's no sufficiently sure match (see
 * MatchMode) or the search failed.
 */
export async function resolveZillowMatch(
  address: string,
  city: string,
  { mode = "interactive" }: { mode?: MatchMode } = {},
): Promise<ZillowMatch | null> {
  return (await resolveDetailed(address, city, mode)).match;
}

/** resolveZillowMatch that also says whether Zillow's search failed
 *  (vs. simply no sure match), for callers that should back off. */
export const resolveZillowMatchDetailed = (
  address: string,
  city: string,
  mode: MatchMode,
) => resolveDetailed(address, city, mode);

/**
 * Step 2: the home's details from the listing service, by its zpid (one
 * call). `listed`: the home is on the market, so these are its listing's;
 * otherwise they are Zillow's home facts. "unavailable" when the service
 * has no beds, baths or square footage for this home (or doesn't know it);
 * "failed" for a missing key, an error status (quota used up, not
 * subscribed, the service down), a time-out or an answer that isn't JSON.
 */
async function getPropertyDetails(
  match: ZillowMatch,
): Promise<{ listed: boolean; data: PropertyData } | "unavailable" | "failed"> {
  const answer = await askListingService(match.url, match.zpid, 20_000);
  const left = `quotaRemaining=${answer.quotaRemaining ?? "unknown"}`;
  if (answer.kind === "error") {
    console.error(
      `[property-lookup] details for zpid=${match.zpid} failed: ${answer.detail} ${left}`,
    );
    return "failed";
  }
  const l = answer.kind === "data" ? answer.listing : null;
  if (!l || (l.sqft === null && l.bedrooms === null && l.bathrooms === null)) {
    // Not an app error: the service simply has no numbers for this home.
    console.warn(`[property-lookup] no details for zpid=${match.zpid} ${left}`);
    return "unavailable";
  }
  console.log(
    `[property-lookup] zpid=${match.zpid} status=${l.status ?? "none"} listed=${l.listed}: ${l.bedrooms}bd/${l.bathrooms}ba, ${l.sqft}sqft ${left}`,
  );
  return {
    listed: l.listed,
    data: {
      sqft: l.sqft,
      bedrooms: l.bedrooms,
      // To the halves the form's field takes: bathroomsFloat can come in
      // quarters ("1.75"), and a page loaded before the form rounded
      // listing answers would put that in and refuse to save.
      bathrooms: l.bathrooms === null ? null : Math.round(l.bathrooms * 2) / 2,
      // The photo, status and price are the listing's: an unlisted home's
      // are an old listing's, or none.
      photos: l.listed && l.photo ? [l.photo] : [],
      propertyType: l.propertyType,
      price: l.listed ? l.price : null,
      status: l.listed ? l.status : null,
      zillowUrl: l.zillowUrl ?? match.url,
      city: l.city ?? match.city,
      zipCode: l.zipCode ?? match.zipCode,
    },
  };
}

/**
 * Look up property details by street address + optional city.
 * Works for any California property — listed or not. Details come from
 * the Zillow listing, from Zillow's home facts when the home isn't listed
 * (when asked for), or from public records (when asked for) when Zillow
 * has none; found-without-details when neither has them.
 */
export async function lookupProperty(
  address: string,
  city: string,
  /** records: the public records may be asked when Zillow has no details.
   *  facts: Zillow's home facts for a home that isn't listed may be
   *  returned (detailsSource "facts"); without it they are treated as no
   *  details, as the old listing service had none. Both off unless the
   *  caller asks (see the route, which only lets a form that knows how to
   *  treat them have them). */
  { records = false, facts = false }: { records?: boolean; facts?: boolean } = {},
): Promise<LookupResult> {
  if (address.length < 5) return { found: false };

  console.log(`[property-lookup] resolving: "${address}, ${city}, ${STATE}"`);

  // Step 1: match the address on Zillow (free).
  const { match, failed, certain } = await resolveDetailed(address, city, "interactive");
  if (failed) return { found: false, unavailable: true };
  if (!match) {
    console.warn("[property-lookup] address not found in Zillow autocomplete");
    return { found: false };
  }

  // Step 2: beds/baths/sqft from the listing service (1 call).
  const details = await getPropertyDetails(match);
  if (typeof details !== "string" && (details.listed || facts)) {
    return {
      found: true,
      detailsAvailable: true,
      // Facts for a home that isn't listed: the records are not asked.
      detailsSource: details.listed ? "listing" : "facts",
      ...details.data,
    };
  }
  // Why the records were asked: the listing service failed, rather than
  // having no details for this home. The form says which.
  const detailsFailed = details === "failed";
  // Step 3: no details from Zillow (or facts the caller can't take), or
  // the details service failed — ask the public records for the home
  // Zillow matched. Only this lookup does: the Zillow listing check and
  // the after-save link never spend a records request. And only for a
  // certain match: a request costs money, and a guessed home's numbers
  // would be the wrong ones.
  const record =
    records && certain
      ? await lookupPropertyRecord({
          zpid: match.zpid,
          streetLine: match.streetLine,
          unit: match.unit,
          city: match.city,
          zipCode: match.zipCode,
          isSameStreet: sameStreetAs(match.streetName),
        })
      : "none";
  if (
    typeof record !== "string" &&
    (record.sqft !== null || record.bedrooms !== null || record.bathrooms !== null)
  ) {
    console.log(
      `[property-lookup] from public records: ${record.bedrooms}bd/${record.bathrooms}ba, ${record.sqft}sqft`,
    );
    return {
      found: true,
      detailsAvailable: true,
      detailsSource: "records",
      ...(detailsFailed ? { detailsError: true as const } : {}),
      sqft: record.sqft,
      bedrooms: record.bedrooms,
      bathrooms: record.bathrooms,
      photos: [],
      propertyType: record.propertyType,
      price: null,
      status: null,
      zillowUrl: match.url,
      city: match.city,
      zipCode: match.zipCode,
    };
  }
  return {
    found: true,
    detailsAvailable: false,
    ...(detailsFailed ? { detailsError: true as const } : {}),
    sqft: null,
    bedrooms: null,
    bathrooms: null,
    photos: [],
    propertyType: null,
    price: null,
    status: null,
    zillowUrl: match.url,
    city: match.city,
    zipCode: match.zipCode,
  };
}

/**
 * What one listing check found (see fetchListingStatus):
 *   ok       a status was read (upper case, e.g. "PENDING"; see mapListing in
 *            src/lib/listing-service.ts). `contingency` is what the answer
 *            said about a contingency, for the listing check's log.
 *            `pendingSince`: for a PENDING or CONTINGENT status, the day
 *            ("YYYY-MM-DD") Zillow's price history says it went under
 *            contract this time; null otherwise, or when it doesn't say.
 *   no_data  the service answered, but has nothing for this home: it
 *            doesn't know it, or the answer has no data or no status
 *   error    the service failed: an error status (429 when the plan's
 *            monthly calls are used up, 403 when not subscribed, 5xx), a
 *            time-out, no connection, an answer that isn't JSON, or any
 *            other error message. `detail` is short ("429: You have
 *            exceeded the MONTHLY quota...", "timeout") and never holds the
 *            key or the request address.
 * Every result also says what the answer said about the plan's monthly
 * calls (QuotaInfo).
 */
export type ListingStatusResult = QuotaInfo &
  (
    | { kind: "ok"; status: string; contingency: string | null; pendingSince: string | null }
    | { kind: "no_data" }
    | { kind: "error"; detail: string }
  );

/**
 * What an answer said about the listing service plan's monthly calls:
 *   quotaRemaining  how many are left after this one
 *                   (X-RateLimit-Requests-Remaining); null when there was
 *                   no answer, or it didn't say.
 *   quotaResetsAt   when they renew (milliseconds, like Date.now), from
 *                   X-RateLimit-Requests-Reset; only there when the answer
 *                   said (see quotaResetSeconds).
 */
export type QuotaInfo = { quotaRemaining: number | null; quotaResetsAt?: number };

/** The message in an answer: RapidAPI's gateway answers {"messages": "..."}
 *  or {"message": "..."}, the service {"error": {"message": "..."}} or
 *  {"error": "..."}. Null when there is none. */
function answerMessage(answer: unknown): string | null {
  if (!answer || typeof answer !== "object") return null;
  const a = answer as Record<string, unknown>;
  const error =
    a.error && typeof a.error === "object"
      ? (a.error as Record<string, unknown>).message
      : a.error;
  for (const m of [a.messages, a.message, error]) {
    if (typeof m === "string" && m.trim()) return m;
  }
  return null;
}

/** At most 200 characters on one line, without the key. */
const shorten = (text: string, apiKey: string) =>
  text.split(apiKey).join("…").replace(/\s+/g, " ").trim().slice(0, 200);

/** The message in an error answer's body, or its first 200 characters. */
function errorBodyText(body: string, apiKey: string): string {
  let text = body;
  try {
    text = answerMessage(JSON.parse(body)) ?? body;
  } catch {
    // Not JSON: the raw text.
  }
  return shorten(text, apiKey);
}

/** A thrown fetch error, in short: only its name (and a network code), as
 *  a message can carry the request address. */
function failureDetail(err: unknown): string {
  const e = err as { name?: string; cause?: { code?: unknown } } | null;
  const name = e?.name ?? "Error";
  const code = typeof e?.cause?.code === "string" ? e.cause.code : null;
  return name === "TimeoutError" || name === "AbortError"
    ? "timeout"
    : code
      ? `${name} (${code})`
      : name;
}

/** One property-details answer, read: the home's details ("data"),
 *  nothing for this home ("no_data"), or the service failing ("error"),
 *  as ListingStatusResult describes them. */
type ServiceAnswer = QuotaInfo &
  (
    | { kind: "data"; listing: ListingDetails }
    | { kind: "no_data" }
    | { kind: "error"; detail: string }
  );

/** Just the QuotaInfo of an answer (quotaResetsAt only when it has one). */
const quotaOf = ({ quotaRemaining, quotaResetsAt }: QuotaInfo): QuotaInfo =>
  quotaResetsAt === undefined ? { quotaRemaining } : { quotaRemaining, quotaResetsAt };

/**
 * Asks the listing service about one home: by `zpid`, or by its Zillow
 * link when no zpid is known (see propertyDetailsUrl). One request, never
 * retried; never throws. The key goes in a header, and never into a
 * `detail`.
 */
async function askListingService(
  zillowUrl: string,
  zpid: number | string | null,
  timeoutMs: number,
): Promise<ServiceAnswer> {
  const apiKey = process.env.RAPIDAPI_KEY;
  if (!apiKey) return { kind: "error", detail: "RAPIDAPI_KEY not set", quotaRemaining: null };
  let quota: QuotaInfo = { quotaRemaining: null };
  try {
    const res = await fetch(propertyDetailsUrl(zillowUrl, zpid), {
      headers: {
        "x-rapidapi-host": LISTING_SERVICE_HOST,
        "x-rapidapi-key": apiKey,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const resetIn = quotaResetSeconds(res.headers);
    quota = {
      quotaRemaining: quotaRemaining(res.headers),
      ...(resetIn === null ? {} : { quotaResetsAt: Date.now() + resetIn * 1000 }),
    };
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      const text = errorBodyText(body, apiKey);
      return {
        kind: "error",
        detail: text ? `${res.status}: ${text}` : String(res.status),
        ...quota,
      };
    }
    const answer: unknown = await res.json();
    const { status, data } = (answer && typeof answer === "object" ? answer : {}) as {
      status?: unknown;
      data?: unknown;
    };
    if (status !== "OK") {
      // Not knowing the home is an answer; anything else is the service
      // failing.
      const message = shorten(answerMessage(answer) ?? "", apiKey);
      if (NOT_FOUND_TEXT.test(message)) return { kind: "no_data", ...quota };
      return {
        kind: "error",
        detail: `${res.status}: ${message || "the answer wasn't OK"}`,
        ...quota,
      };
    }
    if (!data || typeof data !== "object" || Object.keys(data).length === 0) {
      return { kind: "no_data", ...quota };
    }
    return { kind: "data", listing: mapListing(data), ...quota };
  } catch (err) {
    // A time-out, no connection, or an answer that isn't JSON.
    return { kind: "error", detail: failureDetail(err), ...quota };
  }
}

/**
 * Fetch ONLY the current listing status for a Zillow URL. Used by the
 * daily Zillow listing check (src/lib/listing-check.ts) to detect "PENDING"
 * transitions. The service has no
 * status-only request, so this is the same property-details call as the
 * form's (one per home), by the zpid in the link. Never throws: a failure
 * comes back as { kind: "error" }, so the check can tell "the service is
 * down" from "no listing for this home".
 */
export async function fetchListingStatus(
  zillowUrl: string,
): Promise<ListingStatusResult> {
  const answer = await askListingService(zillowUrl, null, 15_000);
  if (answer.kind === "error") {
    console.error(`[fetchListingStatus] ${answer.detail} for ${zillowUrl}`);
    return answer;
  }
  const status = answer.kind === "data" ? answer.listing.status : null;
  if (answer.kind === "no_data" || !status) {
    return { kind: "no_data", ...quotaOf(answer) };
  }
  return {
    kind: "ok",
    status,
    contingency: answer.listing.contingency,
    pendingSince: answer.listing.pendingSince,
    ...quotaOf(answer),
  };
}

/**
 * Whether a Zillow status string indicates the listing has gone under
 * contract. Treat both PENDING and CONTINGENT as triggers — both mean
 * "destage is coming."
 */
export function isPendingLikeStatus(status: string | null): boolean {
  if (!status) return false;
  const s = status.toUpperCase();
  return (
    s.includes("PENDING") ||
    s.includes("CONTINGENT") ||
    s.includes("UNDER_CONTRACT")
  );
}
