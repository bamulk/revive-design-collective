import "server-only";
import { cache } from "react";
import { getViewer } from "@/lib/session";
import { isTeamRole } from "@/lib/permissions";
import { createAdminClient } from "@/lib/supabase/admin";
import { emailIlikePattern, sameEmail } from "@/lib/email-match";

export type PortalClient = { id: string; name: string | null };

/**
 * The clients row for the signed-in portal user, looked up once per
 * render (React cache()): the portal layout and its pages share one
 * answer, so a page's RLS-scoped queries can wait for it and never run
 * before a first-time sign-in has been linked.
 *
 *  - Signed out, or a team member → null, and nothing is looked up or
 *    written.
 *  - A row whose `auth_user_id` is this user → that row.
 *  - First-time client sign-in: look up clients by email and write
 *    `auth_user_id` so RLS can scope subsequent queries.
 *  - Email matches no client → null.
 *
 * Never redirects; the layout decides where each case goes.
 */
export const getPortalClient = cache(async (): Promise<PortalClient | null> => {
  const viewer = await getViewer();
  const user = viewer.user;
  if (!user || isTeamRole(viewer.role)) return null;

  // Use the admin client for the initial lookup since RLS only lets a
  // client read their OWN row, and on first login auth_user_id isn't
  // linked yet.
  const admin = createAdminClient();

  const { data: byId } = await admin
    .from("clients")
    .select("id, name")
    .eq("auth_user_id", user.id)
    .maybeSingle();
  if (byId) return byId;
  if (!user.email) return null;

  // Escaped pattern + exact re-check, so `_` / `%` in an address can't
  // match (and link) a different client's row.
  const { data: byEmailRows } = await admin
    .from("clients")
    .select("id, name, email, auth_user_id")
    .ilike("email", emailIlikePattern(user.email))
    .limit(5);
  const byEmail =
    (byEmailRows ?? []).find(
      (r) => sameEmail(r.email, user.email) && !r.auth_user_id,
    ) ?? null;
  // Only auto-link if no other auth user has already claimed this row,
  // also at the moment of writing (two first visits at once).
  if (!byEmail || byEmail.auth_user_id) return null;
  const { error } = await admin
    .from("clients")
    .update({ auth_user_id: user.id })
    .eq("id", byEmail.id)
    .is("auth_user_id", null);
  if (error) {
    console.error("[portal] could not link the client row", error.message);
  }
  return { id: byEmail.id, name: byEmail.name };
});
