import { PageHeader } from "@/components/ui";
import { getViewer } from "@/lib/session";
import PasskeyManager from "@/components/PasskeyManager";

/**
 * Personal account page for team members — currently hosts the
 * passkey manager. The (app) layout already gates this to signed-in
 * team members, so no extra role check here.
 */
export default async function AccountPage() {
  // Shared with the layout: no extra lookup.
  const viewer = await getViewer();
  const user = viewer.user;
  const profile = { full_name: viewer.fullName, role: viewer.role };

  return (
    <div className="space-y-6 max-w-2xl">
      <PageHeader
        title="Account"
        subtitle={`${profile?.full_name ?? user?.email ?? ""}${
          profile?.role ? ` · ${profile.role.replace(/_/g, " ")}` : ""
        }`}
      />
      <section className="bg-white dark:bg-slate-900 border rounded-xl p-5 space-y-1 text-sm">
        <div className="text-xs uppercase tracking-wide text-slate-500 dark:text-slate-400">
          Signed in as
        </div>
        <div className="font-medium text-slate-900 dark:text-slate-100">
          {user?.email}
        </div>
      </section>
      <PasskeyManager />
    </div>
  );
}
