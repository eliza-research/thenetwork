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
const gatheringMonth = /^\d{4}-(0[1-9]|1[0-2])$/;
const venueRef = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;
const timestamp = (value: unknown): value is number => safeNumber(value) && value >= 0 && Number.isFinite(new Date(value).getTime());
const newYorkMonth = (at: number): string => {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit" }).formatToParts(at);
  const year = parts.find(part => part.type === "year")?.value ?? "";
  const month = parts.find(part => part.type === "month")?.value ?? "";
  return `${year.padStart(4, "0")}-${month}`;
};

/** The console only needs the public venue, window and review state. */
export function gatheringFromService(value: unknown): GatheringView | undefined {
  const row = record(value);
  const venue = record(row?.venue);
  if (!row || !venue || row.app !== "ntwrk" || row.city !== "nyc" || typeof row.id !== "string" || !gatheringId.test(row.id)
    || typeof row.month !== "string" || !gatheringMonth.test(row.month)
    || typeof venue.id !== "string" || !venueRef.test(venue.id)
    || typeof venue.name !== "string" || !venue.name.trim() || venue.name.length > 200
    || (venue.kind !== "curated" && venue.kind !== "listing") || !timestamp(row.startsAt) || !timestamp(row.endsAt)
    || row.endsAt - row.startsAt < 30 * 60_000 || row.endsAt - row.startsAt > 6 * 60 * 60_000
    || row.month !== newYorkMonth(row.startsAt) || row.month !== newYorkMonth(row.endsAt - 1)
    || !safeNumber(row.capacity) || row.capacity < 3 || row.capacity > 150
    || !safeNumber(row.revision)
    || (row.status === "draft" ? row.revision !== 0 : (row.status === "approved" || row.status === "rejected") ? row.revision !== 1 : true)) return;
  return { id: row.id, month: row.month, venue: { id: venue.id, kind: venue.kind, name: venue.name },
    startsAt: row.startsAt, endsAt: row.endsAt, capacity: row.capacity, revision: row.revision, status: row.status };
}
