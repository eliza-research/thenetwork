import { describe, expect, test } from "vitest";
import { PgPeopleStore } from "../src/pg-store.ts";
describe("PgPeopleStore domain and work-mode trimming", () => {
  test("padded person and source reach SQL trimmed", async () => {
    const calls: unknown[][] = [];
    const row = { domain: "friendship", enabled: true, origin_brand: "ntwrk", source: "onboarding", enabled_at: new Date(1), disabled_at: null, jobs_seeking: true, jobs_offering: false, gigs_seeking: false, gigs_offering: false, cofounder_open: false, updated_at: new Date(1) };
    const sql = Object.assign((_s: TemplateStringsArray, ...values: unknown[]) => { calls.push(values); return Promise.resolve([row]); },
      { array: (v: unknown) => v }) as never;
    const store = new PgPeopleStore(sql);
    await store.setMemberDomain({ personId: " p1 ", domain: "friendship", enabled: true, source: " onboarding ", at: 1 } as never);
    await store.setWorkModes({ personId: " p1 ", modes: { jobsSeeking: true }, at: 1 } as never);
    await store.getWorkModes(" p1 ");
    const flat = calls.flat();
    expect(flat).toContain("p1");
    expect(flat).toContain("onboarding");
    expect(flat).not.toContain(" p1 ");
    expect(flat).not.toContain(" onboarding ");
  });
});
