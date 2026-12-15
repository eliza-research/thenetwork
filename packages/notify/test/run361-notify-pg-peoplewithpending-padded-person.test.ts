import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("notify-pg-peoplewithpending-padded-person", () => {
  test("notify-pg-peoplewithpending-padded-person", () => {
    { const source = readFileSync(new URL("../src/pg-store.ts", import.meta.url), "utf8"); expect(source).toContain("trim(person_id) as person_id"); }
    { expect(source).toContain("peopleWithPending"); }
  });
});
