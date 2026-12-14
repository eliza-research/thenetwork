import { describe, expect, test } from "vitest";
import { MemoryPeopleStore } from "../src/store.ts";

describe("platform-store-agestanding-alias", () => {
  test("platform-store-agestanding-alias", () => {
    const s = new MemoryPeopleStore();
    await s.createPerson({ id: "p1", e164: "+12125550101", method: "staff", at: 1, lowestAge: 30, phoneHash: "h" });
    const standing = await s.ageStanding("p1", "h");
    if (standing.signup) standing.signup.initialMinorAge = 99;
    expect((await s.ageStanding("p1", "h")).signup?.initialMinorAge).not.toBe(99);
  });
});
