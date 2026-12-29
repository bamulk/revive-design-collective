import { createClient } from "@/lib/supabase/server";
import CollapsibleSection from "@/components/CollapsibleSection";
import ActivityFeed from "@/components/ActivityFeed";
import { condense, type ActivityRow } from "@/lib/activity-items";

/**
 * Activity history for a single stage — mirrors the global Activity feed
 * (same rendering + photo condensing) but scoped to one stage, with the
 * type filters off and no self-links. Streamed in via Suspense so it never
 * blocks the stage page's first paint. Visible to any internal user
 * (activity_log RLS = is_internal_user()).
 */
export default async function StageActivity({
  stageId,
  isAdmin,
}: {
  stageId: string;
  isAdmin: boolean;
}) {
  const supabase = await createClient();
  let query = supabase
    .from("activity_log")
    .select(
      "id, kind, actor_id, actor_name, actor_email, stage_id, stage_address, details, created_at",
    )
    .eq("stage_id", stageId);
  // Stagers and lead stagers see no money: payment entries are left out
  // of the query, and any amount in the rest is dropped before it is
  // sent to the browser.
  if (!isAdmin) query = query.neq("kind", "payment_recorded");
  const { data } = await query
    .order("created_at", { ascending: false })
    .limit(500);

  const rows = (data ?? []) as ActivityRow[];
  const items = condense(isAdmin ? rows : rows.map(withoutMoney));

  return (
    <CollapsibleSection
      id={`stage-${stageId}-activity`}
      title="Activity"
      subtitle={`${items.length} ${items.length === 1 ? "entry" : "entries"}`}
    >
      <ActivityFeed
        items={items}
        showFilters={false}
        linkToStage={false}
        emptyText="No activity logged for this stage yet."
      />
    </CollapsibleSection>
  );
}

/** Money-looking keys never shown to the crew (e.g. arrival_issue's fee). */
const MONEY_KEY = /amount|price|total|fee|paid|invoice|discount/i;

function withoutMoney(row: ActivityRow): ActivityRow {
  if (!row.details) return row;
  const details: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row.details)) {
    if (!MONEY_KEY.test(k)) details[k] = v;
  }
  return { ...row, details };
}

/** Suspense placeholder mirroring the collapsed section header. */
export function StageActivityFallback() {
  return (
    <div className="flex items-center gap-3 bg-white dark:bg-slate-900 border rounded-xl shadow-sm px-4 sm:px-5 py-3.5">
      <span className="inline-flex items-center justify-center w-8 h-8 rounded-lg bg-amber-50 text-brand ring-1 ring-amber-100" />
      <div className="h-4 w-24 bg-slate-100 dark:bg-slate-800 rounded animate-pulse" />
    </div>
  );
}
