import { describe, expect, test } from "vitest";
import { DAY } from "@thenetwork/core";
import { rowsFromGame } from "../db/writer.ts";
import { game, T } from "./consent-fixture.ts";

describe("consent-first game mode (NYC)", () => {
  test("age levels: an under-13 joiner is declined and can't be proposed; a stated minor is flagged", async () => {
    const g = await game({ scenario: "under_13_join" });
    await g.control({ type: "step", ms: 4 * DAY });
    const r = await g.control({ type: "check_scenario" });
    expect((r.data as { pass: boolean }).pass).toBe(true);
    const s = g.state();
    const kid = s.members.find(m => m.declined)!;
    expect(kid).toBeDefined();
    expect(kid.minor).toBe(true);
    const decline = s.feed.find(f => /under 13/.test(f.text))!;
    expect(decline.members).toBeUndefined();
    const adult = s.members.find(m => m.joined && !m.minor)!;
    const refused = await g.control({ type: "propose", participants: [kid.id, adult.id] });
    expect(refused.error).toContain("declined at join");
    // The rows written to Postgres keep only the id and the decline (archived network guide 6.3).
    const rows = rowsFromGame(g);
    expect(rows.members.find(m => m.id === kid.id)).toMatchObject({ name: null, home_city: null, home_area: null, age: null, bio: null, prefs: {}, invited_by: null, joined_at: null, account_status: "removed" });
    expect(rows.opportunities.filter(o => JSON.stringify(o).includes(kid.id))).toEqual([]);
    for (const t of ["channel_identities", "facets", "intents", "presence", "messages", "participations", "feedback"] as const)
      expect([t, rows[t].filter(r => r.member_id === kid.id || r.from_id === kid.id)]).toEqual([t, []]);
    expect(rows.edges.filter(e => e.from_id === kid.id || e.to_id === kid.id)).toEqual([]);
    expect(rows.events.filter(e => e.actor_id === kid.id || e.object_id === kid.id)).toEqual([]);

    const t = await game({ scenario: "stated_minor_first_message" });
    await t.control({ type: "step", ms: 4 * DAY });
    expect(((await t.control({ type: "check_scenario" })).data as { pass: boolean }).pass).toBe(true);
    const teen = t.state().members.find(m => m.id === t.scenarioIds.teen)!;
    expect(teen.minor).toBe(true);
  }, T);

  test("invited friends join and appear in the graph", async () => {
    const g = await game({ scenario: "newcomer_wave" });
    await g.control({ type: "step", ms: 7 * DAY });
    const s = g.state();
    expect(s.members.length).toBeGreaterThan(250);
    const newIds = s.members.filter(m => !/^ny-/.test(m.id)).map(m => m.id);
    expect(newIds.length).toBeGreaterThan(0);
    expect(s.edges.some(e => e.type === "invited_by" && newIds.includes(e.to))).toBe(true);
    expect(s.feed.some(f => f.kind === "growth")).toBe(true);
  }, T);
});
