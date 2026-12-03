import { DAY, HOUR, SimClock, type Clock } from "../../../packages/core/src/clock.ts";
import { publicEventScanMaxBytes } from "../../../packages/core/src/generated/publicEventCatalog.ts";
import {
  createTwinServer,
  jsonResponse,
  type FaultRule,
  type TrafficRecorder,
  type TwinServer,
} from "../runtime.ts";

export interface NycParkFeedRow {
  guid: string;
  link: { url: string };
  title: string;
  location: string;
  parknames: string;
  starttime: string;
  endtime: string;
  categories: string;
  coordinates: string;
  [key: string]: unknown;
}

export type PublicEventsFaultMode =
  | "none"
  | "content_range"
  | "redirect"
  | "oversized"
  | "invalid_utf8"
  | "conflicting_duplicate";

export interface PublicEventsTwinOptions {
  clock?: Clock;
  traffic?: TrafficRecorder;
  rows?: NycParkFeedRow[];
}

export interface PublicEventsTwin {
  readonly server: TwinServer;
  readonly feedUrl: string;
  fault(rule: FaultRule): void;
  clearFaults(): void;
  setRows(rows: NycParkFeedRow[]): void;
  getRows(): readonly NycParkFeedRow[];
  setFaultMode(mode: PublicEventsFaultMode): void;
  reset(): void;
  stop(): Promise<void>;
}

function formatNyLocalIso(ms: number): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(ms));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:${get("second")}.000`;
}

function formatDateSlash(ms: number): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(ms));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "01";
  return `${get("year")}/${get("month")}/${get("day")}`;
}

function makeDefaultRows(clock: Clock): NycParkFeedRow[] {
  const start1 = clock.now() + 2 * DAY;
  const start2 = clock.now() + 3 * DAY;
  return [
    {
      guid: "900001",
      link: { url: `https://www.nycgovparks.org/events/${formatDateSlash(start1)}/washington-square-acoustic-session` },
      title: "Evening Acoustic Session at Washington Square",
      location: "Washington Square Arch",
      parknames: "Washington Square Park",
      starttime: formatNyLocalIso(start1),
      endtime: formatNyLocalIso(start1 + 2 * HOUR),
      categories: "Music|Arts & Culture",
      coordinates: "40.7308,-73.9973",
    },
    {
      guid: "900002",
      link: { url: `https://www.nycgovparks.org/events/${formatDateSlash(start2)}/prospect-park-botanical-walk` },
      title: "Morning Botanical Walk in Prospect Park",
      location: "Grand Army Plaza Entrance",
      parknames: "Prospect Park",
      starttime: formatNyLocalIso(start2),
      endtime: formatNyLocalIso(start2 + 2 * HOUR),
      categories: "Nature|Hiking",
      coordinates: "40.6738,-73.9699",
    },
  ];
}

export async function createPublicEventsTwin(opts: PublicEventsTwinOptions = {}): Promise<PublicEventsTwin> {
  const clock = opts.clock ?? new SimClock();
  let rows: NycParkFeedRow[] = opts.rows ? structuredClone(opts.rows) : makeDefaultRows(clock);
  let faultMode: PublicEventsFaultMode = "none";

  const server = await createTwinServer({
    service: "public-events",
    clock,
    traffic: opts.traffic,
    handler: async ({ req, url }) => {
      if (req.method !== "GET" || url.pathname !== "/resource/w3wp-dpdi.json") {
        return jsonResponse({ error: `Unknown path ${url.pathname}` }, 404);
      }

      if (faultMode === "redirect") {
        return new Response(null, {
          status: 302,
          headers: { location: `${url.origin}/resource/redirected.json` },
        });
      }

      if (faultMode === "invalid_utf8") {
        return new Response(new Uint8Array([0x5b, 0xff, 0xfe, 0xfd, 0x5d]), {
          status: 200,
          headers: { "content-type": "application/json; charset=utf-8" },
        });
      }

      if (faultMode === "oversized") {
        const padding = "x".repeat(publicEventScanMaxBytes + 4096);
        const huge = JSON.stringify([{ guid: "999999", title: padding }]);
        return new Response(huge, {
          status: 200,
          headers: { "content-type": "application/json; charset=utf-8" },
        });
      }

      let outRows: NycParkFeedRow[] = rows.map((r) => structuredClone(r));
      if (faultMode === "conflicting_duplicate" && outRows.length > 0) {
        const dup = structuredClone(outRows[0]!);
        dup.title = `${dup.title} (Conflicting Duplicate)`;
        outRows.push(dup);
      }

      // Apply Socrata $order
      const orderParam = url.searchParams.get("$order")?.trim();
      if (orderParam) {
        const [field, dir] = orderParam.split(/\s+/);
        const desc = dir?.toUpperCase() === "DESC";
        if (field) {
          outRows.sort((a, b) => {
            const av = String(a[field] ?? "");
            const bv = String(b[field] ?? "");
            const cmp = av < bv ? -1 : av > bv ? 1 : 0;
            return desc ? -cmp : cmp;
          });
        }
      }

      // Apply Socrata $limit
      const limitParam = url.searchParams.get("$limit");
      if (limitParam !== null) {
        const limit = Number(limitParam);
        if (Number.isFinite(limit) && limit >= 0) {
          outRows = outRows.slice(0, Math.floor(limit));
        }
      }

      // Apply Socrata $select
      const selectParam = url.searchParams.get("$select")?.trim();
      const projected = selectParam
        ? outRows.map((row) => {
            const fields = selectParam
              .split(",")
              .map((f) => f.trim())
              .filter(Boolean);
            const item: Record<string, unknown> = {};
            for (const f of fields) {
              if (Object.hasOwn(row, f)) item[f] = row[f];
            }
            return item;
          })
        : outRows;

      const headers: Record<string, string> = {};
      if (faultMode === "content_range") {
        headers["content-range"] = `items 0-${Math.max(0, projected.length - 1)}/1000`;
      }

      return jsonResponse(projected, 200, headers);
    },
  });

  return {
    server,
    feedUrl: `${server.origin}/resource/w3wp-dpdi.json`,
    fault: (rule) => server.fault(rule),
    clearFaults: () => server.clearFaults(),
    setRows(next) {
      rows = structuredClone(next);
    },
    getRows: () => structuredClone(rows),
    setFaultMode(mode) {
      faultMode = mode;
    },
    reset() {
      server.clearFaults();
      server.clearTraffic();
      rows = opts.rows ? structuredClone(opts.rows) : makeDefaultRows(clock);
      faultMode = "none";
    },
    stop: () => server.stop(),
  };
}
