import { PlusCircle, Home as HomeIcon } from "lucide-react";
import { createClient } from "@/lib/supabase/server";
import { getViewer } from "@/lib/session";
import { applyCrewHorizonAll, crewHorizonISO, CREW_HORIZON_DAYS } from "@/lib/crew-horizon";
import { fetchAllRows } from "@/lib/fetch-all";
import { PageHeader, LinkButton } from "@/components/ui";
import CalendarEventsAdmin from "./CalendarEventsAdmin";
import CalendarView, {
  type CalendarStage,
  type CalendarEvent,
} from "./CalendarView";

export const dynamic = "force-dynamic";

/**
 * Calendar page: shows every stage_date and destage_date as colored
 * pills on a month grid or week list. Cancelled stages are excluded.
 */
export default async function CalendarPage() {
  const supabase = await createClient();
  // Who is looking, the stages and the manual calendar entries load
  // together. Every non-cancelled/estimate stage ever (~800 and
  // growing) — page past the 1000-row cap.
  const [viewer, stages, { data: customRows }] = await Promise.all([
    getViewer(),
    fetchAllRows((from, to) =>
      supabase
        .from("stages")
        .select("id, address, status, stage_date, destage_date, clients(name)")
        .not("status", "in", "(cancelled,estimate)")
        .order("id")
        .range(from, to),
    ),
    // Manual (non-stage) entries — holidays, warehouse days, vacations.
    supabase
      .from("calendar_events")
      .select("id, title, event_date, end_date, note, created_by")
      .order("event_date"),
  ]);
  const user = viewer.user;
  const isAdmin = viewer.isAdmin;
  const customEvents: CalendarEvent[] = (customRows ?? []).map((e: any) => ({
    id: e.id,
    title: e.title,
    event_date: e.event_date,
    end_date: e.end_date ?? null,
    note: e.note ?? null,
    can_delete: isAdmin || (!!user && e.created_by === user.id),
  }));

  // Crew only see the next few days of upcoming stages and destages.
  const visibleStages = isAdmin
    ? (stages ?? [])
    : applyCrewHorizonAll((stages ?? []) as any[], crewHorizonISO());
  const events: CalendarStage[] = (visibleStages as any[]).map((s: any) => ({
    id: s.id,
    address: s.address,
    status: s.status,
    stage_date: s.stage_date,
    destage_date: s.destage_date,
    client_name: s.clients?.name ?? null,
  }));

  return (
    <div className="space-y-6">
      <PageHeader
        title="Calendar"
        subtitle={
          isAdmin
            ? "Stage and destage dates by month or week"
            : `Your jobs through the next ${CREW_HORIZON_DAYS} days`
        }
        actions={
          <>
            <LinkButton href="/stages/groups" variant="secondary">
              <HomeIcon size={14} /> Stages
            </LinkButton>
            {isAdmin && (
              <LinkButton href="/stages/new">
                <PlusCircle size={14} /> New stage
              </LinkButton>
            )}
          </>
        }
      />
      {/* Whole team can add entries; admins can remove any, everyone
          else only their own. */}
      <CalendarEventsAdmin events={customEvents} />
      <CalendarView
        stages={events}
        events={customEvents}
        isAdmin={isAdmin}
      />
    </div>
  );
}
