import type { Metadata, Viewport } from "next";

// Every state of the pay page (including "not active" and the error
// screen): kept out of search engines, and zoomable. Someone reading
// amounts on a phone must be able to zoom; the staff app turns pinch-zoom
// off in the root layout.
export const metadata: Metadata = {
  title: "Pay invoice · Revive Design Collective",
  robots: { index: false, follow: false },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 5,
  userScalable: true,
};

export default function PayLayout({ children }: { children: React.ReactNode }) {
  return children;
}
