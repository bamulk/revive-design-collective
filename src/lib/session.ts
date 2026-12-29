import "server-only";
import { cache } from "react";
import { createClient } from "@/lib/supabase/server";

export type Viewer = {
  user: { id: string; email: string | null } | null;
  role: string | null;
  fullName: string | null;
  isAdmin: boolean;
};

const SIGNED_OUT: Viewer = {
  user: null,
  role: null,
  fullName: null,
  isAdmin: false,
};

/**
 * Who is signed in, and their team role, looked up once per server
 * render: the (app) layout, the page and every streamed section share
 * one answer (React cache()). Outside a render (a server action) each
 * call looks again.
 *
 * getClaims() checks the session token's signature against the
 * project's published signing keys, so it needs no call to the auth
 * server for each page (the keys are fetched once and kept for a few
 * minutes). Then ONE profiles lookup for the role and name.
 *
 * No profile row means "not on the team" (role null). A failed lookup
 * is NOT that: it throws, so the page shows its error screen instead
 * of sending a team member to the portal or the dashboard.
 */
export const getViewer = cache(async (): Promise<Viewer> => {
  const supabase = await createClient();
  const { data, error } = await supabase.auth.getClaims();
  const claims = data?.claims;
  if (error || !claims?.sub) return SIGNED_OUT;
  const userId = String(claims.sub);
  const { data: me, error: profileError } = await supabase
    .from("profiles")
    .select("role, full_name")
    .eq("id", userId)
    .maybeSingle();
  if (profileError) {
    throw new Error(`Could not load your profile: ${profileError.message}`);
  }
  const role = (me?.role as string | null | undefined) ?? null;
  return {
    user: {
      id: userId,
      email: typeof claims.email === "string" ? claims.email : null,
    },
    role,
    fullName: (me?.full_name as string | null | undefined) ?? null,
    isAdmin: role === "admin",
  };
});
