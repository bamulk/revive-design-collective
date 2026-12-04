import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { resolveZillowMatch } from "@/lib/property-lookup";

/**
 * Give a stage (or estimate — same table) its Zillow link after a save
 * that left it without one: the form's lookup didn't finish before Save
 * (it waits on the slow details service), the address was changed, or
 * the lookup never ran. The daily pending-listing check
 * (src/lib/listing-check.ts) checks only rows with a link (its own
 * backstop links only strict matches), so without this some would never
 * be checked.
 *
 * Runs after the response (after()). Matching is "confident" — the same
 * house number, street and unit and exactly one such home — because
 * nobody reviews it. The write only lands if the row still has no link
 * and still has the address that was matched.
 */
export async function linkZillowIfMissing(stageId: string): Promise<void> {
  try {
    const admin = createAdminClient();
    const { data: row } = await admin
      .from("stages")
      .select("address, city, zillow_url")
      .eq("id", stageId)
      .maybeSingle();
    if (!row || row.zillow_url || !row.address) return;

    const match = await resolveZillowMatch(row.address, row.city ?? "", {
      mode: "confident",
    });
    if (!match) return;

    let q = admin
      .from("stages")
      .update({ zillow_url: match.url })
      .eq("id", stageId)
      .is("zillow_url", null)
      .eq("address", row.address);
    q = row.city === null ? q.is("city", null) : q.eq("city", row.city);
    const { error } = await q;
    if (error) console.error("[zillow-link]", stageId, error.message);
  } catch (e) {
    console.error("[zillow-link]", stageId, e);
  }
}

const sameText = (a: string | null | undefined, b: string | null | undefined) =>
  (a ?? "").toLowerCase().replace(/\s+/g, " ").trim() ===
  (b ?? "").toLowerCase().replace(/\s+/g, " ").trim();

/**
 * The zillow_url part of an UPDATE. The form's hidden zillow_url field is
 * only sent when that form changed the link (address edited or a lookup
 * ran), so:
 *   - sent → use it ("" clears);
 *   - not sent, address/city unchanged → leave the saved link alone (it may
 *     have been set since the page loaded, e.g. by the listing check's
 *     link backstop);
 *   - not sent but the address/city changed (a save before the page's JS
 *     loaded, an old cached app) → clear it: it belongs to the old address.
 *     linkZillowIfMissing() then finds the new one.
 */
export function zillowUrlPatch(
  formData: FormData,
  prev: { address: string | null; city: string | null } | null,
  next: { address: string | null; city: string | null },
): { zillow_url?: string | null } {
  if (formData.has("zillow_url")) {
    return { zillow_url: String(formData.get("zillow_url") ?? "").trim() || null };
  }
  if (prev && (!sameText(prev.address, next.address) || !sameText(prev.city, next.city))) {
    return { zillow_url: null };
  }
  return {};
}
