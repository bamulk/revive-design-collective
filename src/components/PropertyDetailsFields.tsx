"use client";

import { useState, useCallback, useRef, useEffect } from "react";
import { Search, Loader2, Home, AlertCircle } from "lucide-react";
import {
  fillDetails,
  homeKey,
  lookupStart,
  recordsCouldFill,
  showsToCheck,
  type DetailField,
  type DetailFields,
  type DetailsSource,
  type FilledBy,
} from "@/lib/property-fill";

interface Props {
  defaultSquareFootage?: string | number;
  defaultBedrooms?: string | number;
  defaultBathrooms?: string | number;
  addressInputName?: string;
  cityInputName?: string;
  /** The Zillow link already saved on the row (edit forms). Submitted
   *  unchanged until the address or city is edited. */
  defaultZillowUrl?: string | null;
}

interface PropertyResult {
  sqft: number | null;
  bedrooms: number | null;
  bathrooms: number | null;
  photos: string[];
  propertyType: string | null;
  status: string | null;
  zillowUrl: string | null;
  city: string | null;
  zipCode: string | null;
  /** false: Zillow knows the address but has no beds/baths/sqft for it. */
  detailsAvailable?: boolean;
  /** The details service failed (rather than having no data): with
   *  detailsAvailable false, or with details from public records. */
  detailsError?: boolean;
  /** Where beds/baths/sqft came from: the Zillow listing, Zillow's home
   *  facts (the home isn't listed right now), or public records (used when
   *  Zillow has none). */
  detailsSource?: DetailsSource;
}

type LookupNote = "partial" | "detailsError" | "notFound" | "error" | null;

/** Why numbers to check (Zillow's home facts or public records) were last
 *  filled in: facts, because the home isn't listed; records, because Zillow
 *  had no details; recordsDown, because Zillow's listing service failed. */
type CheckReason = "facts" | "records" | "recordsDown";

/** Address + city, normalised, so "123 main st" and "123 Main St " agree. */
const addressKey = (address: string, city: string) =>
  `${address}|${city}`.toLowerCase().replace(/\s+/g, " ").trim();

export default function PropertyDetailsFields({
  defaultSquareFootage = "",
  defaultBedrooms = "",
  defaultBathrooms = "",
  addressInputName = "address",
  cityInputName = "city",
  defaultZillowUrl = null,
}: Props) {
  // The three fields, plus what a lookup last put in each (`filled`). One
  // state, so a lookup that finishes while someone is typing decides
  // against what is in the fields at that moment (see fillDetails).
  // checkReason: why numbers to check last filled a field in (see
  // CheckReason). Kept with the fields so it is decided by the same answer
  // that filled them.
  const [details, setDetails] = useState<{
    fields: DetailFields;
    filled: FilledBy;
    checkReason?: CheckReason;
  }>(() => ({
    fields: {
      sqft: String(defaultSquareFootage),
      beds: String(defaultBedrooms),
      baths: String(defaultBathrooms),
    },
    filled: {},
  }));
  const setField = (field: DetailField, value: string) =>
    setDetails((cur) => ({ ...cur, fields: { ...cur.fields, [field]: value } }));
  // The same, for the lookup to read when it starts (it is memoised, and
  // runs from a timer).
  const detailsRef = useRef(details);
  useEffect(() => {
    detailsRef.current = details;
  }, [details]);
  const [photos, setPhotos] = useState<string[]>([]);
  const [propertyType, setPropertyType] = useState<string | null>(null);
  const [propertyStatus, setPropertyStatus] = useState<string | null>(null);
  // A Zillow link belongs to ONE address. The saved link (defaultZillowUrl)
  // belongs to the address the form opened with; a looked-up link to the
  // address it was found for (urlKey). A link only counts while the
  // address + city in the form still match, so an edited address never
  // keeps the old house's link — and typing the original back brings the
  // saved one back. Keys are read from the inputs after mount; before
  // that both are null (= unchanged).
  const [zillowUrl, setZillowUrl] = useState<string | null>(null);
  const [urlKey, setUrlKey] = useState<string | null>(null);
  // The same two, for the lookup to read when its answer arrives (as
  // detailsRef).
  const linkRef = useRef({ url: zillowUrl, key: urlKey });
  useEffect(() => {
    linkRef.current = { url: zillowUrl, key: urlKey };
  }, [zillowUrl, urlKey]);
  const [openingKey, setOpeningKey] = useState<string | null>(null);
  const [currentKey, setCurrentKey] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [note, setNote] = useState<LookupNote>(null);
  const [photoIdx, setPhotoIdx] = useState(0);
  const abortRef = useRef<AbortController | null>(null);
  const fieldsetRef = useRef<HTMLFieldSetElement>(null);
  // The street address the last home was found for. Not the city: staff
  // usually type that after the first lookup. Read when a lookup fails.
  const foundStreetRef = useRef<string | null>(null);
  // The city this form typed into a blank city field itself (see "Auto-fill
  // the city"), until someone confirms it. An address that exists in
  // several cities is matched by best guess, and the server asks no records
  // for a guess. Sent back as the city, though, the guess would look typed,
  // and the guessed home would be asked about after all. So a lookup that
  // starts on its own (a field was left) asks for no records while the city
  // field still holds this text. Changing the city, or tapping "Look up
  // from address", makes the city the user's.
  const guessedCityRef = useRef<string | null>(null);
  // The address + city (addressKey) of the last lookup that got an answer
  // (found or not), whose answer the form holds, and the note it left.
  // Every lookup spends one of the listing service plan's monthly calls,
  // so leaving a field without changing the address doesn't look it up
  // again (lookupStart). "Look up from address" always does. Cleared when
  // a lookup fails: that may have cleared the answer's numbers.
  const answeredRef = useRef<{ key: string; note: LookupNote } | null>(null);
  // The address + city of the lookup on its way (null: none).
  const inFlightKeyRef = useRef<string | null>(null);

  /** The inputs of the form THIS component sits in (not just the first
   *  <form> on the page). */
  const getInputs = useCallback(() => {
    const form = fieldsetRef.current?.closest("form");
    return {
      addrEl:
        form?.querySelector<HTMLInputElement>(
          `input[name="${addressInputName}"]`,
        ) ?? null,
      cityEl:
        form?.querySelector<HTMLInputElement>(
          `input[name="${cityInputName}"]`,
        ) ?? null,
    };
  }, [addressInputName, cityInputName]);

  /** `tapped`: started by the "Look up from address" button, not by a
   *  field being left. */
  const lookup = useCallback(async (tapped = false) => {
    const { addrEl, cityEl } = getInputs();
    const address = addrEl?.value?.trim() ?? "";
    const city = cityEl?.value?.trim() ?? "";
    if (!address) return;
    const key = addressKey(address, city);
    const start = lookupStart({
      key,
      tapped,
      answeredKey: answeredRef.current?.key ?? null,
      inFlightKey: inFlightKeyRef.current,
    });
    if (start === "cancel") {
      // Back to the address whose answer the form holds, while a lookup
      // for another address is on its way: stop that one (its answer would
      // land on this address), and bring back this answer's note.
      abortRef.current?.abort();
      abortRef.current = null;
      inFlightKeyRef.current = null;
      setLoading(false);
      setNote(answeredRef.current?.note ?? null);
    }
    if (start !== "lookup") return;
    const street = addressKey(address, "");
    if (tapped) guessedCityRef.current = null;
    const cityIsAGuess = city !== "" && city === guessedCityRef.current;

    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    inFlightKeyRef.current = key;

    setLoading(true);
    setNote(null);

    try {
      // records=1: this form knows public records from listing details
      // (see fillDetails), so the lookup may fall back to them. Asked for
      // only when they could fill something: a records request costs
      // money, and they never replace what is already in a field. And not
      // while the city is this form's own guess (see guessedCityRef).
      // facts=1: this form also tells Zillow's home facts (for a home that
      // isn't listed) apart from listing details, so it may have them. They
      // come with the same call, so they cost nothing extra.
      const params = new URLSearchParams({ address, facts: "1" });
      const { fields, filled } = detailsRef.current;
      if (!cityIsAGuess && recordsCouldFill(fields, filled)) params.set("records", "1");
      if (city) params.set("city", city);
      const res = await fetch(`/api/property-lookup?${params}`, {
        signal: ac.signal,
      });
      if (!res.ok) throw new Error(`Lookup failed (${res.status})`); // 503 = Zillow down
      const json = await res.json();

      if (!json.found) {
        // No home for this address: numbers public records filled in for
        // the home found before are not this address's. Unless that home
        // was found for this very address + city (the search came back
        // empty this once): its link still counts (see activeZillowUrl),
        // so its numbers stay too.
        const link = linkRef.current;
        const sameHome = link.key === addressKey(address, city) ? link.url : null;
        setDetails((cur) => ({
          ...cur,
          ...fillDetails(cur.fields, cur.filled, {
            sqft: null,
            bedrooms: null,
            bathrooms: null,
            zillowUrl: sameHome,
          }),
        }));
        setNote("notFound");
        // Answered: the same address and city aren't looked up again on
        // their own (a failed lookup is, on the next field left).
        answeredRef.current = { key, note: "notFound" };
        return;
      }

      const d = json as PropertyResult;
      foundStreetRef.current = street;
      // Listing details fill every field they have. Zillow's home facts
      // and public records only fill empty ones: they never replace what
      // was typed or what the form opened with. Either way, numbers they
      // filled in for another home are cleared first.
      setDetails((cur) => {
        const next = fillDetails(cur.fields, cur.filled, d);
        // A field this answer filled has a new entry in `filled`.
        const filledNow =
          (d.detailsSource === "facts" || d.detailsSource === "records") &&
          (["sqft", "beds", "baths"] as const).some(
            (f) => next.filled[f] && next.filled[f] !== cur.filled[f],
          );
        return {
          ...next,
          checkReason: !filledNow
            ? cur.checkReason
            : d.detailsSource === "facts"
              ? "facts"
              : d.detailsError
                ? "recordsDown"
                : "records",
        };
      });
      setPhotos(d.photos ?? []);
      setPhotoIdx(0);
      setPropertyType(d.propertyType ?? null);
      setPropertyStatus(d.status ?? null);
      const answerNote: LookupNote =
        d.detailsAvailable === false
          ? d.detailsError
            ? "detailsError"
            : "partial"
          : null;
      if (answerNote) setNote(answerNote);
      // Answered (as above).
      answeredRef.current = { key, note: answerNote };

      let resolvedCity = city;
      // Auto-fill the city when Zillow resolved one and the form
      // field is still blank. Dispatch an 'input' event so any
      // listening React state on the city input picks it up.
      if (d.city && cityEl && cityEl.value.trim() === "") {
        const setter = Object.getOwnPropertyDescriptor(
          window.HTMLInputElement.prototype,
          "value",
        )?.set;
        setter?.call(cityEl, d.city);
        cityEl.dispatchEvent(new Event("input", { bubbles: true }));
        resolvedCity = d.city;
        // The city filled in here was this answer's: leaving the city
        // field next doesn't ask about the same home again.
        answeredRef.current = {
          key: addressKey(address, resolvedCity.trim()),
          note: answerNote,
        };
        // Records in this answer: the server held the match certain with
        // no city at all, so this city is not a guess.
        guessedCityRef.current =
          d.detailsSource === "records" ? null : d.city.trim() || null;
      }
      if (d.zillowUrl) {
        setZillowUrl(d.zillowUrl);
        setUrlKey(addressKey(address, resolvedCity));
      }
    } catch (err: unknown) {
      if ((err as Error)?.name !== "AbortError") {
        console.error("[property-lookup]", err);
        // No answer for this address. When its street address is not the
        // one the last home was found for, numbers public records filled
        // in for that home are not known to be this address's: clear the
        // ones nobody has changed, as a "not found" answer does. A retry
        // that works fills in this address's own.
        if (
          foundStreetRef.current !== null &&
          foundStreetRef.current !== street
        ) {
          setDetails((cur) => ({
            ...cur,
            ...fillDetails(cur.fields, cur.filled, {
              sqft: null,
              bedrooms: null,
              bathrooms: null,
              zillowUrl: null,
            }),
          }));
        }
        setNote("error");
        // The answer the form held may have just been cleared (above):
        // leaving a field looks up again, whatever the address.
        answeredRef.current = null;
      }
    } finally {
      if (abortRef.current === ac) {
        setLoading(false);
        inFlightKeyRef.current = null;
      }
    }
  }, [getInputs]);

  // Track the address as it's typed, and auto-trigger on blur of the
  // address/city inputs (skipped by lookup() when the address and city
  // are the ones last answered, or on their way: lookupStart).
  useEffect(() => {
    const { addrEl, cityEl } = getInputs();
    const readKey = () =>
      addressKey(addrEl?.value?.trim() ?? "", cityEl?.value?.trim() ?? "");
    const opening = readKey();
    setOpeningKey((k) => k ?? opening);
    setCurrentKey(opening);

    let timer: ReturnType<typeof setTimeout>;
    const onInput = () => setCurrentKey(readKey());
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const addr = addrEl?.value?.trim() ?? "";
        if (addr.length > 5) lookup();
      }, 600);
    };

    addrEl?.addEventListener("input", onInput);
    cityEl?.addEventListener("input", onInput);
    cityEl?.addEventListener("blur", schedule);
    addrEl?.addEventListener("blur", schedule);

    return () => {
      clearTimeout(timer);
      addrEl?.removeEventListener("input", onInput);
      cityEl?.removeEventListener("input", onInput);
      cityEl?.removeEventListener("blur", schedule);
      addrEl?.removeEventListener("blur", schedule);
    };
  }, [getInputs, lookup]);

  const onOpeningAddress = currentKey === openingKey;
  const lookedUp = zillowUrl && urlKey === currentKey ? zillowUrl : null;
  // Only a link that belongs to the address currently in the form.
  const activeZillowUrl =
    lookedUp ?? (onOpeningAddress ? defaultZillowUrl || null : null);
  // Send zillow_url only when this form changed the link: the address was
  // edited, or a lookup found a different link for it. Otherwise the
  // field is left out and the save keeps whatever link is on file —
  // including one set after this page loaded, and during a save before
  // the page's JS has loaded.
  const changedLink =
    !onOpeningAddress ||
    (lookedUp !== null && lookedUp !== (defaultZillowUrl || null));
  // Public records can be out of date, so say so for as long as a field
  // still shows a number they filled in, whatever a later lookup did (it
  // may have failed, or still be on its way). Zillow's home facts get no
  // note (see below).
  const checkShown = showsToCheck(details.fields, details.filled);
  // "Couldn't find" next to a still-valid saved link would contradict it.
  // So would "couldn't be filled in" over numbers the facts or records
  // filled in for this same home (an earlier lookup had them, this one did
  // not).
  const shownNote =
    (note === "notFound" && activeZillowUrl) ||
    ((note === "partial" || note === "detailsError") &&
      showsToCheck(details.fields, details.filled, homeKey(zillowUrl)))
      ? null
      : note;

  /** Pretty-print property type for display. */
  const typeLabel = propertyType
    ?.replace(/_/g, " ")
    .toLowerCase()
    .replace(/\b\w/g, (c) => c.toUpperCase());

  const statusLabel = propertyStatus
    ?.replace(/_/g, " ")
    .toLowerCase()
    .replace(/\b\w/g, (c) => c.toUpperCase());

  return (
    <fieldset
      ref={fieldsetRef}
      className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900/40 p-3 space-y-3"
    >
      <legend className="px-1 text-xs font-medium uppercase tracking-wide text-slate-600 dark:text-slate-400 flex items-center gap-1.5">
        <Home size={13} />
        Property details
      </legend>

      {/* Empty value = "no link for this address" (clears it). */}
      {changedLink && (
        <input type="hidden" name="zillow_url" value={activeZillowUrl ?? ""} />
      )}

      {/* Lookup button */}
      <button
        type="button"
        onClick={() => lookup(true)}
        disabled={loading}
        className="flex items-center gap-1.5 text-xs font-medium text-[var(--brand)] hover:text-[var(--brand-hover)] disabled:opacity-50"
      >
        {loading ? (
          <Loader2 size={14} className="animate-spin" />
        ) : (
          <Search size={14} />
        )}
        {loading ? "Searching Zillow…" : "Look up from address"}
      </button>

      {shownNote && (
        <p role="status" className="text-xs text-amber-600 dark:text-amber-300 flex items-start gap-1">
          <AlertCircle size={13} className="mt-px shrink-0" />
          {shownNote === "partial"
            ? "Found on Zillow, but its beds, baths and square footage couldn't be filled in automatically (common before a home is listed). Enter them below."
            : shownNote === "detailsError"
              ? "Found on Zillow, but Zillow's listing service isn't answering right now, so beds, baths and square footage couldn't be filled in. Try again later, or enter them below."
              : shownNote === "notFound"
                ? "Couldn't find this address on Zillow — check the spelling, or enter details manually"
                : "The lookup didn't go through — try again, or enter details manually"}
        </p>
      )}
      {/* On its own line, so no other note can take its place. None for
          Zillow's home facts: homes are staged before they are listed, so
          that is the usual case and needs no warning. They still only fill
          empty fields. */}
      {checkShown && details.checkReason !== "facts" && (
        <p role="status" className="text-xs text-amber-600 dark:text-amber-300 flex items-start gap-1">
          <AlertCircle size={13} className="mt-px shrink-0" />
          {details.checkReason === "recordsDown"
            ? "Filled in from public records because Zillow's listing service isn't answering right now. Check the numbers before saving."
            : "Filled in from public records because Zillow had no details for this home. Check the numbers before saving."}
        </p>
      )}

      {/* Beds / baths / sqft */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <label className="block text-sm">
          Square footage
          <input
            name="square_footage"
            type="number"
            min={0}
            step={1}
            inputMode="numeric"
            value={details.fields.sqft}
            onChange={(e) => setField("sqft", e.target.value)}
            placeholder="e.g. 1850"
            className="mt-1 w-full border rounded px-3 py-2.5 text-base bg-white dark:bg-slate-900"
          />
        </label>
        <label className="block text-sm">
          Bedrooms
          <input
            name="bedrooms"
            type="number"
            min={0}
            step={1}
            inputMode="numeric"
            value={details.fields.beds}
            onChange={(e) => setField("beds", e.target.value)}
            placeholder="e.g. 3"
            className="mt-1 w-full border rounded px-3 py-2.5 text-base bg-white dark:bg-slate-900"
          />
        </label>
        <label className="block text-sm">
          Bathrooms
          <input
            name="bathrooms"
            type="number"
            min={0}
            step={0.5}
            inputMode="decimal"
            value={details.fields.baths}
            onChange={(e) => setField("baths", e.target.value)}
            placeholder="e.g. 2.5"
            className="mt-1 w-full border rounded px-3 py-2.5 text-base bg-white dark:bg-slate-900"
          />
        </label>
      </div>

      {/* Info chips */}
      {(typeLabel || statusLabel) && (
        <div className="flex flex-wrap gap-2 text-xs text-slate-600 dark:text-slate-400">
          {typeLabel && (
            <span className="bg-slate-200 dark:bg-slate-700/60 rounded px-2 py-0.5">
              {typeLabel}
            </span>
          )}
          {statusLabel && (
            <span className="bg-slate-200 dark:bg-slate-700/60 rounded px-2 py-0.5">
              {statusLabel}
            </span>
          )}
        </div>
      )}

      {/* Photo + Zillow link */}
      {(photos.length > 0 || activeZillowUrl) && (
        <div className="space-y-2">
          {photos.length > 0 && (
            <div className="rounded-lg overflow-hidden bg-slate-100 dark:bg-slate-800">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={photos[0]}
                alt="Property"
                className="w-full h-48 sm:h-56 object-cover"
              />
            </div>
          )}
          {activeZillowUrl && (
            <a
              href={activeZillowUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 text-xs font-medium text-blue-600 dark:text-blue-300 hover:text-blue-800 dark:hover:text-blue-300"
            >
              View photos &amp; details on Zillow →
            </a>
          )}
        </div>
      )}
    </fieldset>
  );
}
