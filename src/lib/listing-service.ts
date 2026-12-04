/**
 * The Zillow listing service: OpenWeb Ninja's "Real-Time Real-Estate Data"
 * on RapidAPI (same RAPIDAPI_KEY and x-rapidapi-* headers as the service it
 * replaced, "Zillow.com Live Data Scraper", which has answered 502 to every
 * request since about 10/19/26).
 *
 *   GET https://real-time-real-estate-data.p.rapidapi.com/property-details?zpid=<zpid>
 *   → {"status": "OK", "request_id": ..., "parameters": {...}, "data": {...}}
 *
 * `data` is Zillow's whole page for the home (about 250 KB). Unlike the old
 * service, it answers for homes that aren't listed too (homeStatus "OTHER",
 * "SOLD", "RECENTLY_SOLD"…), with Zillow's home facts. Every answer carries
 * X-RateLimit-Requests-Remaining: what is left of the plan's monthly calls
 * (10,000 on the Pro plan since 10/23/26; 100 on the free plan);
 * X-RateLimit-Requests-Reset, when they renew, is read too if it comes.
 *
 * Pure: no fetch here (src/lib/property-lookup.ts asks), so the reading of an
 * answer can be tested on its own (scripts/test-listing-check.mjs).
 */
import { addDaysISO, pacificISO } from "@/lib/time";

export const LISTING_SERVICE_HOST = "real-time-real-estate-data.p.rapidapi.com";
export const PROPERTY_DETAILS_PATH = "/property-details";

/** What one property-details answer says about a home (see mapListing). */
export interface ListingDetails {
  /** Upper case ("FOR_SALE", "PENDING", "CONTINGENT", "OTHER"…); null when
   *  the answer has none. */
  status: string | null;
  /** On the market: for sale, pending, contingent or coming soon. A home
   *  that isn't (off market, sold) still comes with Zillow's home facts,
   *  which can be out of date. */
  listed: boolean;
  bedrooms: number | null;
  bathrooms: number | null;
  sqft: number | null;
  /** The main photo (full size), only from Zillow's photo host. */
  photo: string | null;
  propertyType: string | null;
  price: number | null;
  city: string | null;
  zipCode: string | null;
  /** The home's Zillow page, from its path in the answer. */
  zillowUrl: string | null;
  /** What made it contingent, or the MLS's own status text ("Active",
   *  "Pending", "Contingent-Show"…). For the listing check's log only: no
   *  contingent home was seen while this was written, so the mapping is
   *  confirmed on real runs. */
  contingency: string | null;
  /** The day ("YYYY-MM-DD") the home went pending or contingent this time,
   *  from Zillow's price history (pendingSinceFrom). Only for a status of
   *  PENDING or CONTINGENT; null otherwise, or when the history doesn't
   *  say. */
  pendingSince: string | null;
}

type Obj = Record<string, unknown>;

const obj = (v: unknown): Obj | null =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null;

/** A non-empty string, trimmed; null otherwise. */
const text = (v: unknown): string | null =>
  typeof v === "string" && v.trim() ? v.trim() : null;

/** A count or size: a finite number, not negative. */
const count = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;

/** Only Zillow's own photo host, over https: the form shows it as an <img>. */
function zillowPhoto(v: unknown): string | null {
  const s = text(v);
  if (!s) return null;
  try {
    const u = new URL(s);
    return u.protocol === "https:" && u.hostname === "photos.zillowstatic.com" ? s : null;
  } catch {
    return null;
  }
}

/** MLS status words that mean an offer was accepted but the home is still
 *  shown for sale (MetroList writes "Contingent-Show", for one). */
const CONTINGENT_TEXT = /contingent|under contract|backup/i;

/** Statuses of a home on the market. */
const LISTED = new Set(["FOR_SALE", "PENDING", "CONTINGENT", "COMING_SOON"]);

/** Price-history events that mean an offer was accepted ("Pending sale",
 *  "Contingent", "Under contract", "Accepted offer", "Backup offers"). */
const PENDING_EVENT = /pending|contingent|under contract|accepted offer|backup/i;
/** Price-history events that end a listing or start a new one: a pending
 *  event older than one of these was an earlier listing's. */
const LISTING_EVENT =
  /listed for sale|relisted|back on market|sold|listing removed|removed|withdrawn|expired|cancel/i;
/** The oldest day believed in a price history. */
const OLDEST_DAY = "2000-01-01";
/** The furthest a Date can go (new Date(ms).toISOString() throws past it). */
const MAX_DATE_MS = 8.64e15;

/** A real calendar day, "YYYY-MM-DD", or null. */
function calendarDay(v: unknown): string | null {
  const s = text(v);
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const t = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s ? s : null;
}

/** A price-history `time` (milliseconds), or null. */
const eventMs = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= MAX_DATE_MS ? v : null;

/**
 * The day the home's CURRENT pending or contingent period began, from the
 * `priceHistory` in a property-details answer: entries like {date:
 * "2026-10-11", time: 1791676800000, event: "Pending sale", price,
 * source}. Read newest first (by time, else by date; Zillow's own order is
 * not relied on, and only breaks ties), back to the newest listing event
 * (LISTING_EVENT: listed, relisted, back on market, sold, removed…), which
 * starts the current period. Of the pending events (see PENDING_EVENT) since
 * then, the EARLIEST gives the date: a home that went "Contingent" on 9/28
 * and "Pending sale" on 10/10 has been under contract since 9/28 (Brett,
 * 2026-10-23: oldest pending first). Pending events before that listing
 * event are an earlier listing's and don't count. Other events (price
 * changes) are skipped, and so are a rental listing's (postingIsRental),
 * which say nothing about the sale. The date is the entry's own, or,
 * without one, the UTC calendar day of its time (Zillow stores them at
 * midnight UTC). A pending event whose day is before 2000 or after tomorrow
 * (Pacific; `now` is the clock) is not believed. Null when no believable
 * pending event is left.
 */
export function pendingSinceFrom(priceHistory: unknown, now: number = Date.now()): string | null {
  if (!Array.isArray(priceHistory)) return null;
  const events: { e: Obj; at: number }[] = [];
  for (const v of priceHistory) {
    const e = obj(v);
    if (!e || e.postingIsRental === true) continue;
    const day = calendarDay(e.date);
    const at = eventMs(e.time) ?? (day ? Date.parse(`${day}T00:00:00Z`) : null);
    if (at !== null) events.push({ e, at });
  }
  // Newest first; Array.prototype.sort keeps the given order on a tie.
  events.sort((a, b) => b.at - a.at);
  const latest = addDaysISO(pacificISO(new Date(now)), 1);
  let earliest: string | null = null;
  for (const { e, at } of events) {
    const event = text(e.event);
    if (!event) continue;
    if (PENDING_EVENT.test(event)) {
      const day = calendarDay(e.date) ?? new Date(at).toISOString().slice(0, 10);
      if (day >= OLDEST_DAY && day <= latest && (earliest === null || day < earliest)) {
        earliest = day;
      }
      continue;
    }
    // The current period starts here; anything older is an earlier listing's.
    if (LISTING_EVENT.test(event)) break;
  }
  return earliest;
}

/**
 * Reads a property-details answer's `data`:
 *   status   PENDING when Zillow says so (homeStatus, or the isPending
 *            flag); else CONTINGENT when the listing carries a contingent
 *            type, or the MLS's status reads contingent / under contract /
 *            backup (such a listing stays FOR_SALE on Zillow); else
 *            homeStatus upper-cased.
 *   listed   status FOR_SALE, PENDING or CONTINGENT, or coming soon.
 *   pendingSince  for PENDING or CONTINGENT only: pendingSinceFrom of the
 *            answer's priceHistory (`now` is its clock).
 * Anything missing or of the wrong type comes back null.
 */
export function mapListing(data: unknown, now: number = Date.now()): ListingDetails {
  const d = obj(data) ?? {};
  const sub = obj(d.listingSubType) ?? {};
  const subSnake = obj(d.listing_sub_type) ?? {};
  const resoFacts = obj(d.resoFacts) ?? {};
  const attribution = obj(d.attributionInfo) ?? {};

  const homeStatus = text(d.homeStatus)?.toUpperCase() ?? null;
  const contingentType = text(d.contingentListingType);
  const trueStatus = text(attribution.trueStatus);
  const pending =
    homeStatus === "PENDING" || sub.isPending === true || subSnake.is_pending === true;
  const contingent = !!contingentType || (!!trueStatus && CONTINGENT_TEXT.test(trueStatus));
  const status = pending ? "PENDING" : contingent ? "CONTINGENT" : homeStatus;
  const comingSoon = sub.isComingSoon === true || subSnake.is_comingSoon === true;

  const hdpUrl = text(d.hdpUrl);
  return {
    status,
    listed: (status !== null && LISTED.has(status)) || comingSoon,
    bedrooms: count(d.bedrooms),
    // bathroomsFloat has the halves ("2.5"); bathrooms is a whole number.
    bathrooms: count(resoFacts.bathroomsFloat) ?? count(d.bathrooms),
    sqft: count(d.livingArea) ?? count(d.livingAreaValue),
    photo: zillowPhoto(d.hiResImageLink) ?? zillowPhoto(d.desktopWebHdpImageLink),
    propertyType: text(d.homeType),
    price: count(d.price),
    city: text(d.city),
    zipCode: text(d.zipcode),
    zillowUrl: hdpUrl?.startsWith("/homedetails/") ? `https://www.zillow.com${hdpUrl}` : null,
    contingency: contingentType ?? trueStatus,
    pendingSince:
      status === "PENDING" || status === "CONTINGENT"
        ? pendingSinceFrom(d.priceHistory, now)
        : null,
  };
}

/** The Zillow id in a Zillow home link (".../123456_zpid/"), or null. */
export function zpidFromZillowUrl(url: string | null | undefined): string | null {
  return String(url ?? "").match(/(\d+)_zpid/)?.[1] ?? null;
}

/** The property-details request for a home: by its Zillow id, or by its
 *  Zillow link only when no id is known. */
export function propertyDetailsUrl(zillowUrl: string, zpid?: number | string | null): string {
  const url = new URL(`https://${LISTING_SERVICE_HOST}${PROPERTY_DETAILS_PATH}`);
  const id = zpid != null && /^\d+$/.test(String(zpid)) ? String(zpid) : zpidFromZillowUrl(zillowUrl);
  if (id) url.searchParams.set("zpid", id);
  else url.searchParams.set("url", zillowUrl);
  return url.toString();
}

/** What is left of the plan's monthly calls (X-RateLimit-Requests-Remaining),
 *  or null when the answer doesn't say. */
export function quotaRemaining(headers: { get(name: string): string | null }): number | null {
  const v = headers.get("x-ratelimit-requests-remaining")?.trim();
  return v && /^\d+$/.test(v) ? Number(v) : null;
}

/** The longest wait for the plan's month to renew that is believed (a
 *  month and a day). */
const MAX_RESET_SECONDS = 32 * 24 * 60 * 60;

/** How many seconds until the plan's monthly calls renew
 *  (X-RateLimit-Requests-Reset, which RapidAPI sends next to Remaining; not
 *  in the answers saved when this was written, so it may never come). Null
 *  when the answer doesn't say, or says 0 or more than a month (misread:
 *  taken as not saying). */
export function quotaResetSeconds(headers: { get(name: string): string | null }): number | null {
  const v = headers.get("x-ratelimit-requests-reset")?.trim();
  if (!v || !/^\d+$/.test(v)) return null;
  const s = Number(v);
  return s > 0 && s <= MAX_RESET_SECONDS ? s : null;
}

/** An answer whose status isn't "OK" because the home isn't known, as
 *  opposed to the service failing. */
export const NOT_FOUND_TEXT =
  /\bnot\s+found\b|\bno\s+(?:property|properties|data|results?|listing|home)\b|\bdoes\s*n[o']?t\s+exist\b|\bdata\s+unavailable\b/i;
