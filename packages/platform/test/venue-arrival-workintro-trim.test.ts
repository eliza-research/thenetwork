import { describe, expect, test } from "vitest";
import { listVenues, upsertMeetupArrival, upsertWorkIntro } from "../src/venue-store.ts";
describe("venue arrival and work-intro trimming", () => {
  test("padded ids reach SQL trimmed and the list limit is finite", async () => {
    const calls: unknown[][] = [];
    const row = { id: "x", app_id: "friends", opportunity_id: "o1", member_id: "m1", state: "arrived", eta_mins: null, safe_cue: "", backup_venue_id: null, updated_at: new Date(1), channel: "warm_email", intro_sent_at: null, slot_confirmed_at: null, meet_url: null, followup_due_at: null, followup_sent_at: null, stage: "introduced" };
    const sql = Object.assign((_s: TemplateStringsArray, ...values: unknown[]) => { calls.push(values); return Promise.resolve([row]); },
      { array: (v: unknown) => v, begin: async (fn: (tx: unknown) => Promise<unknown>) => fn(sql) }) as never;
    await upsertMeetupArrival(sql, "friends" as never, { opportunityId: "o1", memberId: "m1", state: "arrived", safeCue: " red hat ", updatedAt: 1 } as never);
    await upsertWorkIntro(sql, "friends" as never, { opportunityId: "o1", channel: "warm_email", meetUrl: " https://meet.test/x ", stage: " introduced ", updatedAt: 1 } as never);
    await listVenues(sql, { city: " nyc ", limit: NaN } as never).catch(() => []);
    const flat = calls.flat();
    expect(flat).toContain("red hat");
    expect(flat).toContain("https://meet.test/x");
    expect(flat).toContain("introduced");
    expect(flat).toContain("nyc");
    expect(flat).toContain(1000);
    expect(flat).not.toContain(" red hat ");
  });
});
