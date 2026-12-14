import { describe, expect, test } from "vitest";
import { importPublicEvents } from "../service/import-public-events.ts";

describe("importPublicEvents solo age evidence", () => {
  test("must be 18 years old to attend overrides an all-ages statement", async () => {
    const captured: unknown[] = [];
    const tx = Object.assign(
      async (_strings: TemplateStringsArray, ...values: unknown[]) => { captured.push(...values); return []; },
      { json: (value: unknown) => value },
    );
    const sql = { begin: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx) };
    const row = (guid: number, description: string) => ({
      guid,
      link: { url: `https://www.nycgovparks.org/events/2026/12/20/winter-walk-${guid}` },
      title: "Winter Walk",
      location: "Central Park",
      parknames: "Central Park",
      starttime: "2026-12-20T10:00:00",
      endtime: "2026-12-20T12:00:00",
      categories: "Nature",
      coordinates: "40.7829,-73.9654",
      description,
    });
    const rows = [
      row(101, "Open to all ages. Must be 18 years old to attend."),
      row(102, "Open to all ages."),
      row(103, "Participants must be 21 or older to register."),
    ];
    const result = await importPublicEvents(
      sql as Parameters<typeof importPublicEvents>[0],
      { now: () => Date.UTC(2026, 11, 14, 12, 0, 0) } as Parameters<typeof importPublicEvents>[1],
      (async () => Response.json(rows)) as Parameters<typeof importPublicEvents>[2],
      {} as Parameters<typeof importPublicEvents>[3],
    );
    expect(result).toEqual({ published: true, events: 3 });
    const events = captured.find((value): value is Array<Record<string, unknown>> => Array.isArray(value))!;
    const byId = new Map(events.map(event => [event.source_id, event]));
    expect(byId.get("101")).toMatchObject({ solo_all_ages: false, solo_minimum_age: 18 });
    expect(byId.get("102")).toMatchObject({ solo_all_ages: true, solo_minimum_age: null });
    expect(byId.get("103")).toMatchObject({ solo_all_ages: false, solo_minimum_age: 21 });
  });
});
