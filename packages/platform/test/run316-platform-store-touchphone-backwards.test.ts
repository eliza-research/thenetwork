import { describe, expect, test } from "vitest";
import { MemoryPeopleStore } from "../src/store.ts";

describe("platform-store-touchphone-backwards", () => {
  test("platform-store-touchphone-backwards", () => {
    const s = new MemoryPeopleStore();
    await s.createPerson({ id: "p1", e164: "+12125550101", method: "staff", at: 5000, lowestAge: 30 });
    await s.touchPhone("+12125550101", 1000);
    expect((await s.findPhone("+12125550101"))?.lastSeenAt).toBe(5000);
  });
});
