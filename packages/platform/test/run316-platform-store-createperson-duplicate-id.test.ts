import { describe, expect, test } from "vitest";
import { MemoryPeopleStore } from "../src/store.ts";

describe("platform-store-createperson-duplicate-id", () => {
  test("platform-store-createperson-duplicate-id", () => {
    const s = new MemoryPeopleStore();
    await s.createPerson({ id: "p1", e164: "+12125550101", method: "staff", at: 1, lowestAge: 30 });
    await expect(s.createPerson({ id: "p1", e164: "+12125550102", method: "staff", at: 2, lowestAge: 40 })).rejects.toThrow();
  });
});
