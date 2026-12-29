import { redirect } from "next/navigation";
import { getViewer } from "@/lib/session";

/**
 * Server-side guard for admin-only pages. Call at the top of a page
 * server component to redirect employees away from financial /
 * billing / team-management routes.
 */
export async function requireAdmin(): Promise<void> {
  const viewer = await getViewer();
  if (!viewer.user) redirect("/login");
  if (viewer.role !== "admin") redirect("/");
}
