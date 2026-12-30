import { redirect } from "next/navigation";
import Image from "next/image";
import Link from "next/link";
import { LogOut } from "lucide-react";
import { getViewer } from "@/lib/session";
import { isTeamRole } from "@/lib/permissions";
import { getPortalClient } from "@/lib/portal-client";
import SignOutButton from "@/components/SignOutButton";
import PullToRefresh from "@/components/PullToRefresh";

/**
 * Portal layout. Acts as the auth/role gate for the /portal subtree.
 *
 *  - No session → bounce to /portal/login.
 *  - Team member (has a profiles row) → bounce to /.
 *  - First-time client sign-in: look up clients by email and write
 *    `auth_user_id` so RLS can scope subsequent queries.
 *  - Email matches no client → sign out and bounce to /portal/login.
 */
export default async function PortalLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const viewer = await getViewer();
  const user = viewer.user;
  if (!user) redirect("/portal/login");

  // Team members shouldn't end up in the portal — send them home.
  if (isTeamRole(viewer.role)) {
    redirect("/");
  }

  // Match the signed-in user to a clients row (shared with the page,
  // which waits for it so a first sign-in is linked before it queries).
  const client = await getPortalClient();

  if (!client) {
    // No match. We DON'T sign out here — clearing the cookie on a
    // server-side redirect races with the browser's next request and
    // can land us in a redirect loop. Instead, bounce to /portal/login,
    // which now detects the signed-in-but-unmatched state and shows a
    // client-side Sign out button.
    redirect("/portal/login?error=no_match");
  }

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 dark:bg-slate-950">
      <PullToRefresh />
      <header className="bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800">
        <div className="max-w-4xl mx-auto px-4 sm:px-6 py-3 flex items-center justify-between gap-3">
          <Link href="/portal" className="flex items-center gap-2.5">
            <Image
              src="/icon.png"
              alt="Revive Design Collective"
              width={36}
              height={36}
              className="w-9 h-9 object-contain"
              priority
            />
            <div className="leading-tight">
              <div className="font-semibold text-slate-900 dark:text-slate-100">
                Revive Design Collective
              </div>
              {client.name && (
                <div className="text-xs text-slate-500 dark:text-slate-400">
                  {client.name}
                </div>
              )}
            </div>
          </Link>
          <SignOutButton
            redirectTo="/portal/login"
            className="inline-flex items-center gap-1.5 text-sm text-slate-700 dark:text-slate-300 hover:text-rose-700 dark:hover:text-rose-300"
          >
            <LogOut size={14} /> Sign out
          </SignOutButton>
        </div>
      </header>
      <main className="flex-1 max-w-4xl w-full mx-auto px-4 sm:px-6 py-6 sm:py-8">
        {children}
      </main>
    </div>
  );
}
