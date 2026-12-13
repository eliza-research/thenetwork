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
const nonBlank = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
// spec/monthlyGathering.md: the whole window falls in the selected New York
// month, lasts 30 minutes to six hours, and capacity is between 3 and 150.
const monthFormat = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit" });
const localMonth = (at: number): string | undefined => {
  try {
    const parts = monthFormat.formatToParts(at);
    const year = parts.find(part => part.type === "year")?.value;
    const month = parts.find(part => part.type === "month")?.value;
    return year && month ? `${year}-${month}` : undefined;
  } catch { return undefined; }
};

/** The console only needs the public venue, window and review state. */
export function gatheringFromService(value: unknown): GatheringView | undefined {
  const row = record(value);
  const venue = record(row?.venue);
  if (!row || !venue || row.app !== "ntwrk" || row.city !== "nyc" || typeof row.id !== "string" || !gatheringId.test(row.id)
    || typeof row.month !== "string" || !/^\d{4}-(?:0[1-9]|1[0-2])$/.test(row.month) || !nonBlank(venue.id) || !nonBlank(venue.name)
    || (venue.kind !== "curated" && venue.kind !== "listing") || !safeNumber(row.startsAt) || !safeNumber(row.endsAt)
    || row.startsAt < 0 || row.endsAt - row.startsAt < 30 * 60_000 || row.endsAt - row.startsAt > 6 * 3_600_000
    || localMonth(row.startsAt) !== row.month || localMonth(row.endsAt - 1) !== row.month
    || !safeNumber(row.capacity) || row.capacity < 3 || row.capacity > 150
    || !safeNumber(row.revision) || row.revision < 0 || (row.status !== "draft" && row.status !== "approved" && row.status !== "rejected")) return;
  return { id: row.id, month: row.month, venue: { id: venue.id, kind: venue.kind, name: venue.name },
    startsAt: row.startsAt, endsAt: row.endsAt, capacity: row.capacity, revision: row.revision, status: row.status };
}
