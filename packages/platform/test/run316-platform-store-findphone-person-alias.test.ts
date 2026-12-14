import { describe, expect, test } from "vitest";
import { MemoryPeopleStore } from "../src/store.ts";

describe("platform-store-findphone-person-alias", () => {
  test("platform-store-findphone-person-alias", () => {
    const s = new MemoryPeopleStore();
    await s.createPerson({ id: "p1", e164: "+12125550101", method: "staff", at: 1, lowestAge: 30 });
    const ph = await s.findPhone("+12125550101");
    ph!.hold = "recycled_number";
    expect((await s.findPhone("+12125550101"))?.hold).toBeNull();
  });
});
