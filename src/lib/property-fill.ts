/**
 * What a finished address lookup may put in the form's square footage,
 * bedrooms and bathrooms fields (src/components/PropertyDetailsFields.tsx).
 * Kept apart from the component so the rule can be tested on its own.
 *
 *   listing   Zillow listing details of a home on the market. Fills
 *             every field it has a value for, as it always has.
 *   facts     Zillow's home facts, for a home that isn't listed right now.
 *   records   Public records, used when Zillow has no details.
 *   Facts and records can be out of date (a remodel), so they only fill a
 *   field that is EMPTY: never over what someone typed, and never over
 *   what an edit form opened with. The form asks for them to be checked
 *   (showsToCheck).
 *
 * One thing counts as empty that isn't blank: a number an earlier lookup
 * filled in for a DIFFERENT home, which nobody has changed since. That is
 * the other home's number (the address was corrected after the first
 * lookup), so it is cleared before anything is filled in:
 *   - a number facts or public records filled in goes whatever the new
 *     answer is: details from a listing, facts or records, a home without
 *     details, or no home at all. The form runs this rule with an empty
 *     answer when the address is not found, and when a lookup fails after
 *     the street address was changed. (When the address that is not found
 *     is the very address + city the last home was found for, the form
 *     names that home in the empty answer, so its numbers stay.)
 *   - a number a listing filled in goes only when the new answer comes
 *     from facts or public records. After any other answer it stays, as
 *     it always has.
 *
 * And whether a lookup the form asks for goes ahead at all (lookupStart, at
 * the end).
 */

export type DetailField = "sqft" | "beds" | "baths";
export type DetailFields = Record<DetailField, string>;

/** Where a lookup's beds/baths/sqft came from (see above). */
export type DetailsSource = "listing" | "facts" | "records";

/** What a lookup last put in each field: the value, for which home, and
 *  where it came from. A field whose value no longer matches was typed
 *  over, and is the user's from then on. */
export type FilledBy = Partial<
  Record<DetailField, { value: string; home: string; source: DetailsSource }>
>;

export interface LookupDetails {
  sqft: number | null;
  bedrooms: number | null;
  bathrooms: number | null;
  zillowUrl: string | null;
  detailsSource?: DetailsSource;
}

const FIELDS: DetailField[] = ["sqft", "beds", "baths"];

/** Numbers that may be out of date: they only fill empty fields, and the
 *  form asks for them to be checked. */
const toCheck = (source: DetailsSource | undefined) =>
  source === "facts" || source === "records";

/** One name per home: its Zillow id when the link has one (the same home
 *  can come back with two spellings of its link). */
export function homeKey(zillowUrl: string | null | undefined): string {
  return zillowUrl?.match(/(\d+)_zpid/)?.[1] ?? zillowUrl ?? "";
}

export function fillDetails(
  fields: DetailFields,
  filled: FilledBy,
  found: LookupDetails,
): { fields: DetailFields; filled: FilledBy } {
  const onlyEmpty = toCheck(found.detailsSource);
  const home = homeKey(found.zillowUrl);
  const values: Record<DetailField, string | null> = {
    sqft: found.sqft == null ? null : String(found.sqft),
    beds: found.bedrooms == null ? null : String(found.bedrooms),
    // The bathrooms field takes halves; records, and Zillow's bathroomsFloat,
    // can come in quarters ("1.75"), which the form would refuse to save.
    baths: found.bathrooms == null ? null : String(Math.round(found.bathrooms * 2) / 2),
  };

  const next = { ...fields };
  const by = { ...filled };
  for (const f of FIELDS) {
    const value = values[f];
    // Another home's number that nobody has changed is not this home's.
    // One that facts or public records filled in goes whatever this answer
    // has (details, none, or no home at all); a facts or records answer
    // also clears another home's listing number.
    const was = by[f];
    if (
      was &&
      was.home !== home &&
      next[f] === was.value &&
      (onlyEmpty || toCheck(was.source))
    ) {
      next[f] = "";
      delete by[f];
    }
    if (!onlyEmpty) {
      if (value !== null) {
        next[f] = value;
        by[f] = { value, home, source: "listing" };
      }
      continue;
    }
    if (value !== null && next[f].trim() === "") {
      next[f] = value;
      by[f] = { value, home, source: found.detailsSource === "facts" ? "facts" : "records" };
    }
  }
  return { fields: next, filled: by };
}

/** Whether public records could put anything in the form: a field is
 *  empty, or still shows a number an earlier lookup filled in (records
 *  replace that one when it turns out to be another home's). When every
 *  field holds something the user typed or the form opened with, records
 *  fill nothing, so the form does not ask for them: a records request
 *  costs money. Keep in step with fillDetails. */
export function recordsCouldFill(fields: DetailFields, filled: FilledBy): boolean {
  return FIELDS.some((f) => fields[f].trim() === "" || filled[f]?.value === fields[f]);
}

/** Whether a field still shows a number that Zillow's home facts or public
 *  records filled in (so the form can say "check them before saving").
 *  With `home`: only numbers they filled in for that home. */
export function showsToCheck(
  fields: DetailFields,
  filled: FilledBy,
  home?: string,
): boolean {
  return FIELDS.some((f) => {
    const was = filled[f];
    return (
      toCheck(was?.source) &&
      (home === undefined || was.home === home) &&
      fields[f] === was.value
    );
  });
}

/** What the form does when a lookup is asked for (see lookupStart). */
export type LookupStart = "lookup" | "skip" | "cancel";

/**
 * Whether a lookup the form asks for goes ahead. Every lookup spends one of
 * the listing service plan's monthly calls, so leaving the address or city
 * field without changing the address doesn't ask again. Keys are the
 * form's address + city, normalised.
 *   tapped       "Look up from address": always looks up.
 *   inFlightKey  the address of the lookup on its way (null: none).
 *   answeredKey  the address of the last lookup that got an answer, which
 *                the form holds (null: none yet, or a lookup failed since).
 * Returns:
 *   lookup  ask.
 *   skip    don't: this address is on its way, or is the one answered and
 *           nothing else is on its way.
 *   cancel  don't, and stop the lookup on its way: the address was changed
 *           and then changed back, and the answer for the other address
 *           would land on this one's numbers, photo and link.
 */
export function lookupStart({
  key,
  tapped,
  answeredKey,
  inFlightKey,
}: {
  key: string;
  tapped: boolean;
  answeredKey: string | null;
  inFlightKey: string | null;
}): LookupStart {
  if (tapped) return "lookup";
  if (key === inFlightKey) return "skip";
  if (key === answeredKey) return inFlightKey === null ? "skip" : "cancel";
  return "lookup";
}
