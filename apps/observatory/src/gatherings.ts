export interface GatheringDraft {
  month: string;
  venue: { kind: "curated" | "listing"; id: string };
  startsAt: number;
  endsAt: number;
  capacity: number;
}

export interface GatheringView extends GatheringDraft {
  id: string;
  venue: GatheringDraft["venue"] & { name: string };
  status: "draft" | "approved" | "rejected";
  revision: number;
}

export type GatheringRequest = { action: "list" } | { action: "draft"; body: unknown } | { action: "review"; id: string; body: unknown };

export type GatheringResponse = { ok: true; gatherings: GatheringView[] } | { ok: true; gathering: GatheringView } | { ok: false; error: string };

export const gatheringId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const safeNumber = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);

/** The console only needs the public venue, window and review state. */
export function gatheringFromService(value: unknown): GatheringView | undefined {
  const row = record(value);
  const venue = record(row?.venue);
  // Mirror the monthly_gatherings table checks (migration 0055): a row the database
  // could never hold (capacity outside 3..150, a window outside 30 minutes..6 hours,
  // a malformed month, an empty venue, a revision its status cannot carry) is not a
  // gathering the console should render or offer for review.
  if (!row || !venue || row.app !== "ntwrk" || row.city !== "nyc" || typeof row.id !== "string" || !gatheringId.test(row.id)
    || typeof row.month !== "string" || !/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(row.month)
    || typeof venue.id !== "string" || venue.id.length < 1 || venue.id.length > 200
    || typeof venue.name !== "string" || venue.name.length < 1 || venue.name.length > 200
    || (venue.kind !== "curated" && venue.kind !== "listing") || !safeNumber(row.startsAt) || !safeNumber(row.endsAt)
    || row.endsAt - row.startsAt < 30 * 60_000 || row.endsAt - row.startsAt > 6 * 3_600_000
    || !safeNumber(row.capacity) || row.capacity < 3 || row.capacity > 150
    || !safeNumber(row.revision) || (row.status !== "draft" && row.status !== "approved" && row.status !== "rejected")
    || row.revision !== (row.status === "draft" ? 0 : 1)) return;
  return { id: row.id, month: row.month, venue: { id: venue.id, kind: venue.kind, name: venue.name },
    startsAt: row.startsAt, endsAt: row.endsAt, capacity: row.capacity, revision: row.revision, status: row.status };
}
