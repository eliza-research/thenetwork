import { describe, expect, test } from "vitest";
import { MemoryPeopleStore } from "../src/store.ts";
describe("MemoryPeopleStore domain and work-mode trimming", () => {
  test("padded writes match clean lookups and vice versa", async () => {
    const store = new MemoryPeopleStore();
    await store.setWorkModes({ personId: " p1 ", modes: { jobsSeeking: true }, at: 1000 } as never);
    expect((await store.getWorkModes("p1"))?.jobsSeeking).toBe(true);
    await store.setMemberDomain({ personId: " p1 ", domain: "friendship", enabled: true, at: 1000 } as never);
    expect(await store.listMemberDomains("p1")).toHaveLength(1);
    await store.putShareGrant({ personId: " p1 ", fromApp: "ntwrk", toApp: "slop", fields: [], grantedAt: 1000, revokedAt: null } as never);
    expect(await store.shareGrants("p1")).toHaveLength(1);
    await store.block(" p1 ", " p2 ", "ntwrk" as never, 1000);
    expect(await store.isBlocked("p1", "p2")).toBe(true);
    await store.suppress(" hash1 ", "stop", 1000);
    expect(await store.isSuppressed("hash1")).toBe(true);
    await store.unsuppress(" hash1 ");
    expect(await store.isSuppressed("hash1")).toBe(false);
  });
});
