"use client";

import dynamic from "next/dynamic";
import type { MapStage } from "./MapView.impl";

/**
 * Lazy wrapper around the real map. Leaflet touches `window` when it is
 * imported, so importing it during server rendering threw "window is not
 * defined" on every visit. ssr: false keeps it to the browser; it can
 * only be set from a client component, hence this file (same pattern as
 * src/components/TodayMap.tsx).
 */
const MapView = dynamic(() => import("./MapView.impl"), {
  ssr: false,
  loading: () => (
    <div
      role="status"
      aria-label="Loading map"
      className="h-[60vh] sm:h-[70vh] rounded-xl bg-slate-100 dark:bg-slate-800 animate-pulse"
    />
  ),
});

export type { MapStage };
export default MapView;
