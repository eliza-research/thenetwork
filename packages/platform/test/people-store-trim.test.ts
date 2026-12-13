import { describe, expect, test } from "vitest";
import { MemoryPeopleStore } from "../src/store.ts";
describe("MemoryPeopleStore lookup trimming", () => {
  test("padded phone, person, membership and safety lookups find their rows", async () => {
    const store = new MemoryPeopleStore();
    store.people.set("p1", { id: "p1", lowestAge: 30, createdAt: 1000, deletedAt: null, birth: null } as never);
    store.phones.set("+12125550144", { e164: "+12125550144", personId: "p1", verifiedAt: 1000, method: "sms", lastSeenAt: 1000, hold: null } as never);
    store.members.set("ntwrk:p1", { app: "ntwrk", personId: "p1", memberId: "m1", state: "active", profile: {} } as never);
    store.setMinorSignalOpen(" p1 ", true);
    await store.barTeenPool("hash1", "conflict" as never, 1000);
    expect((await store.findPhone(" +12125550144 "))?.personId).toBe("p1");
    expect((await store.getPerson(" p1 "))?.id).toBe("p1");
    expect(await store.memberships(" p1 ")).toHaveLength(1);
    expect((await store.getMembership(" p1 ", "ntwrk" as never))?.memberId).toBe("m1");
    expect(await store.minorSignalOpen("p1")).toBe(true);
    expect(await store.teenBarred(" hash1 ")).toBe(true);
    await store.touchPhone(" +12125550144 ", 2000);
    expect((await store.findPhone("+12125550144"))?.lastSeenAt).toBe(2000);
  });
});
