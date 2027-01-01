/**
 * Links to the pay page (/pay/<token>).
 *
 * Built from configuration, never from the request's Host header: these
 * links go into emails, PDFs and Stripe's return address, and a forged
 * header must not be able to point any of them somewhere else.
 *
 * Pure: no server imports.
 */

const FALLBACK_ORIGIN = "https://revive-design-collective.vercel.app";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(v: unknown): v is string {
  return typeof v === "string" && UUID_RE.test(v);
}

function cleanOrigin(raw: string | undefined): string | null {
  const v = (raw ?? "").trim().replace(/\/+$/, "");
  if (/^https:\/\/[^\s/]+$/.test(v)) return v;
  // A local address is only a usable link on a developer's machine.
  if (
    process.env.NODE_ENV !== "production" &&
    /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(v)
  ) {
    return v;
  }
  return null;
}

/** The app's public origin, no trailing slash. */
export function publicOrigin(): string {
  for (const raw of [
    process.env.NEXT_PUBLIC_APP_URL,
    process.env.NEXT_PUBLIC_SITE_URL,
  ]) {
    const v = cleanOrigin(raw);
    if (v) return v;
  }
  // Vercel sets this to the production domain (no scheme).
  const vercel = (process.env.VERCEL_PROJECT_PRODUCTION_URL ?? "").trim();
  if (vercel) {
    const v = cleanOrigin(`https://${vercel.replace(/^https?:\/\//, "")}`);
    if (v) return v;
  }
  return FALLBACK_ORIGIN;
}

/** The pay page for an invoice, or null without a usable token. */
export function payUrlFor(token: unknown): string | null {
  return isUuid(token) ? `${publicOrigin()}/pay/${token.toLowerCase()}` : null;
}
