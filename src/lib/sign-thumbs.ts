import "server-only";
import { unstable_cache } from "next/cache";
import { createAdminClient } from "@/lib/supabase/admin";
import { signTransformedUrls, type ImgTransform } from "@/lib/photo-urls";

/**
 * Cached batch thumbnail signing for list pages and the stage page.
 *
 * The list pages (stages/groups, board, dashboard) sign ~800 transformed
 * thumbnail URLs per cold render — up to 800 sequential createSignedUrl
 * round-trips (concurrency 12), several seconds of latency. Storage
 * paths are IMMUTABLE (each upload is a unique `${stageId}/...` path that
 * always points at the same bytes), so a signed URL for a path stays
 * good for its object until it expires — safe to cache server-side
 * across requests/users.
 *
 * How the cache is kept from serving dead links:
 * - Links are signed for 7 days and the cache entry is refreshed after
 *   an hour, far inside that.
 * - unstable_cache can still hand back an old entry while it refreshes
 *   in the background (e.g. the first visit after a quiet week), so
 *   each entry records when it was signed, and one older than
 *   MAX_SERVE_AGE is ignored and signed again on the spot.
 * - A group where any path failed to sign is not cached (the error
 *   escapes unstable_cache), so a passing storage hiccup isn't kept for
 *   an hour; that request just uses what did sign.
 * - Paths are cached in small stable groups: every photo of a stage goes
 *   into one of GROUPS buckets picked by the stage folder, so a new
 *   photo re-signs only its bucket, not every thumbnail in the app.
 */
const EXPIRES_IN = 7 * 24 * 60 * 60; // seconds: signed links last 7 days
const REVALIDATE = 60 * 60; // seconds: refresh cache entries hourly
const MAX_SERVE_AGE_MS = 24 * 60 * 60 * 1000; // never serve links older than a day
const GROUPS = 32;
// Groups signed at once. Each cold group runs up to 12 requests itself,
// so this caps a cold page at 6 × 12 instead of 32 × 12, while warm
// (cached) groups still come back in a few quick rounds.
const GROUP_CONCURRENCY = 6;

/** Map over items with at most `limit` running at once, keeping order. */
async function mapLimited<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  return out;
}

function djb2(s: string): string {
  return (djb2n(s) >>> 0).toString(36);
}
function djb2n(s: string): number {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = (((h << 5) + h) + s.charCodeAt(i)) | 0;
  return h;
}

/** Split sorted unique paths into stable buckets by stage folder. */
function groupPaths(paths: string[]): string[][] {
  const unique = Array.from(new Set(paths.filter(Boolean))).sort();
  const buckets = new Map<number, string[]>();
  for (const p of unique) {
    const folder = p.split("/")[0] ?? p;
    const b = (djb2n(folder) >>> 0) % GROUPS;
    const list = buckets.get(b);
    if (list) list.push(p);
    else buckets.set(b, [p]);
  }
  return Array.from(buckets.values());
}

type Signed = { signedAt: number; entries: [string, string][] };

/** Thrown from inside the cached loader so a partial result isn't cached. */
class PartialSigning extends Error {
  constructor(public entries: [string, string][]) {
    super("some paths could not be signed");
  }
}

async function signGroup(
  cacheKey: string[],
  paths: string[],
  sign: () => Promise<[string, string][]>,
): Promise<[string, string][]> {
  const load = async (): Promise<Signed> => {
    const entries = await sign();
    if (entries.length < paths.length) throw new PartialSigning(entries);
    return { signedAt: Date.now(), entries };
  };
  const cached = unstable_cache(load, cacheKey, {
    revalidate: REVALIDATE,
    tags: ["stage-thumbs"],
  });
  try {
    const hit = await cached();
    if (Date.now() - hit.signedAt <= MAX_SERVE_AGE_MS) return hit.entries;
    // Too old to trust (served stale after a long gap): sign afresh.
    return (await load()).entries;
  } catch (e) {
    if (e instanceof PartialSigning) return e.entries;
    throw e;
  }
}

/**
 * Cached batch signing WITHOUT an image transform — for videos (and any
 * non-image media), where Supabase's resize/quality transforms don't
 * apply and would fail. Uses the plain batch `createSignedUrls` API
 * (one round-trip per group).
 */
export async function signPlainCached(
  bucket: string,
  paths: string[],
): Promise<Map<string, string>> {
  const groups = groupPaths(paths);
  if (groups.length === 0) return new Map();
  const results = await mapLimited(groups, GROUP_CONCURRENCY, (group) =>
      signGroup(
        ["sign-plain-v2", `${bucket}:${group.length}:${djb2(group.join("|"))}`],
        group,
        async () => {
          const admin = createAdminClient();
          const { data } = await admin.storage
            .from(bucket)
            .createSignedUrls(group, EXPIRES_IN);
          const out: [string, string][] = [];
          for (const row of data ?? []) {
            if (row.signedUrl && row.path) out.push([row.path, row.signedUrl]);
          }
          return out;
        },
      ),
  );
  return new Map(results.flat());
}

export async function signThumbsCached(
  bucket: string,
  paths: string[],
  transform: ImgTransform,
): Promise<Map<string, string>> {
  const groups = groupPaths(paths);
  if (groups.length === 0) return new Map();
  const tkey = `${transform.width ?? 0}x${transform.height ?? 0}q${transform.quality ?? 0}r${transform.resize ?? ""}`;
  const results = await mapLimited(groups, GROUP_CONCURRENCY, (group) =>
      signGroup(
        ["sign-thumbs-v2", `${bucket}:${tkey}:${group.length}:${djb2(group.join("|"))}`],
        group,
        async () => {
          const admin = createAdminClient();
          const map = await signTransformedUrls(
            admin as unknown as Parameters<typeof signTransformedUrls>[0],
            bucket,
            group,
            transform,
            { expiresIn: EXPIRES_IN },
          );
          return Array.from(map.entries());
        },
      ),
  );
  return new Map(results.flat());
}
