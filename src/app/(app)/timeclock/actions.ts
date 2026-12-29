"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { requireTeamMember } from "@/lib/permissions";
import { entryProblem, type ClockSpan } from "@/lib/timeclock";

/** Returned, not thrown: production hides a thrown message, and the
 *  screen needs the reason. */
export type ClockResult = { ok: true } | { ok: false; error: string };

/** Clock the current user in. No-op if already clocked in. */
export async function clockInAction(): Promise<ClockResult> {
  const { userId } = await requireTeamMember();
  const supabase = await createClient();

  const { data: open } = await supabase
    .from("time_entries")
    .select("id")
    .eq("user_id", userId)
    .is("clock_out", null)
    .maybeSingle();
  if (!open) {
    const { error } = await supabase.from("time_entries").insert({
      user_id: userId,
      clock_in: new Date().toISOString(),
    });
    if (error) return { ok: false, error: `Couldn't clock in: ${error.message}` };
  }
  revalidatePath("/timeclock");
  return { ok: true };
}

/** Clock the current user out (closes their open entry). */
export async function clockOutAction(): Promise<ClockResult> {
  const { userId } = await requireTeamMember();
  const supabase = await createClient();
  const { error } = await supabase
    .from("time_entries")
    .update({ clock_out: new Date().toISOString() })
    .eq("user_id", userId)
    .is("clock_out", null);
  if (error) return { ok: false, error: `Couldn't clock out: ${error.message}` };
  revalidatePath("/timeclock");
  return { ok: true };
}

/** Delete a time entry. RLS limits this to the owner (or an admin). */
export async function deleteEntryAction(entryId: string) {
  await requireTeamMember();
  const supabase = await createClient();
  const { error } = await supabase
    .from("time_entries")
    .delete()
    .eq("id", entryId);
  if (error) throw new Error(error.message);
  revalidatePath("/timeclock");
}

/**
 * The person's entries that could overlap [clockIn, clockOut): started
 * before it ends, and either still running or ended after it starts.
 */
async function nearbyEntries(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string,
  clockInISO: string,
  clockOutISO: string,
): Promise<{ rows: ClockSpan[] } | { error: string }> {
  const { data, error } = await supabase
    .from("time_entries")
    .select("id, clock_in, clock_out")
    .eq("user_id", userId)
    .lt("clock_in", clockOutISO)
    .or(`clock_out.is.null,clock_out.gt."${clockInISO}"`);
  if (error) return { error: `Couldn't check your other entries: ${error.message}` };
  return { rows: (data ?? []) as ClockSpan[] };
}

/**
 * Manually add a completed entry for the current user (e.g. forgot to
 * clock in). The client passes ISO timestamps already converted from the
 * user's local (Pacific) wall-clock inputs. Refused when in the future or
 * overlapping one of their other entries.
 */
export async function addEntryAction(
  clockInISO: string,
  clockOutISO: string,
): Promise<ClockResult> {
  const { userId } = await requireTeamMember();
  const basic = entryProblem(clockInISO, clockOutISO, [], Date.now());
  if (basic) return { ok: false, error: basic };
  const ci = new Date(clockInISO).toISOString();
  const co = new Date(clockOutISO).toISOString();
  const supabase = await createClient();
  const nearby = await nearbyEntries(supabase, userId, ci, co);
  if ("error" in nearby) return { ok: false, error: nearby.error };
  const problem = entryProblem(ci, co, nearby.rows, Date.now());
  if (problem) return { ok: false, error: problem };
  const { error } = await supabase.from("time_entries").insert({
    user_id: userId,
    clock_in: ci,
    clock_out: co,
    edited: true,
  });
  if (error) return { ok: false, error: `Couldn't save the entry: ${error.message}` };
  revalidatePath("/timeclock");
  return { ok: true };
}

/**
 * Edit an entry's clock-in / clock-out times. RLS limits this to the
 * owner (their own entries) or an admin (any entry). The client passes
 * ISO timestamps already converted from local (Pacific) wall-clock inputs.
 * Checked against the entry owner's other entries, and never the future.
 */
export async function updateEntryAction(
  entryId: string,
  clockInISO: string,
  clockOutISO: string,
): Promise<ClockResult> {
  await requireTeamMember();
  const basic = entryProblem(clockInISO, clockOutISO, [], Date.now());
  if (basic) return { ok: false, error: basic };
  const ci = new Date(clockInISO).toISOString();
  const co = new Date(clockOutISO).toISOString();
  const supabase = await createClient();
  const { data: entry } = await supabase
    .from("time_entries")
    .select("id, user_id")
    .eq("id", entryId)
    .maybeSingle();
  if (!entry) return { ok: false, error: "That entry wasn't found." };
  const nearby = await nearbyEntries(supabase, entry.user_id, ci, co);
  if ("error" in nearby) return { ok: false, error: nearby.error };
  const problem = entryProblem(ci, co, nearby.rows, Date.now(), entryId);
  if (problem) return { ok: false, error: problem };
  const { error } = await supabase
    .from("time_entries")
    .update({
      clock_in: ci,
      clock_out: co,
      edited: true,
    })
    .eq("id", entryId);
  if (error) return { ok: false, error: `Couldn't save the entry: ${error.message}` };
  revalidatePath("/timeclock");
  return { ok: true };
}
