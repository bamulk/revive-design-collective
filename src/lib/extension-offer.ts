/**
 * Pure rules for the extension offer (the "extend or destage?" email
 * and its /x/{token} link). No server imports, so it can be tested in
 * plain node.
 */
import { addDaysISO } from "./time";

/** The offer goes out once the destage date is this close... */
export const OFFER_MAX_DAYS = 10;
/** ...and is no longer sent when it's closer than this. */
export const OFFER_MIN_DAYS = 3;

/**
 * Destage dates (YYYY-MM-DD, inclusive) the daily offer job looks for,
 * given today's Pacific date: 3 to 10 days away. A window, not one
 * exact day, so a missed or failed run is caught the next day.
 */
export function offerWindow(todayISO: string): { from: string; to: string } {
  return {
    from: addDaysISO(todayISO, OFFER_MIN_DAYS),
    to: addDaysISO(todayISO, OFFER_MAX_DAYS),
  };
}

/** Whole calendar days from `todayISO` to `destageISO` (both YYYY-MM-DD). */
export function daysUntil(todayISO: string, destageISO: string): number {
  const [y1, m1, d1] = todayISO.split("-").map(Number);
  const [y2, m2, d2] = destageISO.split("-").map(Number);
  return Math.round(
    (Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86_400_000,
  );
}

/** "10 days from today", "1 day from today", "today". */
export function daysFromTodayPhrase(days: number): string {
  if (days === 0) return "today";
  return `${days} day${days === 1 ? "" : "s"} from today`;
}

/**
 * Tokens are made by newExtensionToken(): 24 random bytes as base64url,
 * 32 characters of A-Z a-z 0-9 - _. Anything else in the URL is not a
 * token, and must never reach a PostgREST filter string.
 */
export function isValidExtensionToken(token: unknown): token is string {
  return typeof token === "string" && /^[A-Za-z0-9_-]{16,}$/.test(token);
}

/**
 * Patch to add to a stage update so the stage gets a fresh offer for
 * its new destage date: clears extension_email_sent_at only when the
 * destage date actually changes.
 */
export function offerResetPatch(
  prevDestage: string | null | undefined,
  nextDestage: string | null | undefined,
): { extension_email_sent_at: null } | Record<string, never> {
  const a = prevDestage ? String(prevDestage).slice(0, 10) : null;
  const b = nextDestage ? String(nextDestage).slice(0, 10) : null;
  return a === b ? {} : { extension_email_sent_at: null };
}
