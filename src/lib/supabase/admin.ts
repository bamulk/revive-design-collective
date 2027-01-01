import { createClient } from "@supabase/supabase-js";

export function createAdminClient() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { persistSession: false, autoRefreshToken: false } }
  );
}

/**
 * The service-role client with every read done for real. Inside a page
 * render Next.js shares the result of identical GET fetches, so reading an
 * invoice again after recording a payment would hand back the old
 * balance. Money pages (the pay page) use this one.
 */
export function createFreshAdminClient() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    {
      auth: { persistSession: false, autoRefreshToken: false },
      global: {
        // A signal of its own opts a fetch out of that sharing.
        fetch: (input, init) =>
          fetch(input, { ...init, signal: init?.signal ?? new AbortController().signal }),
      },
    }
  );
}
