import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("notify-pg-recorddelivery-cross-person", () => {
  test("notify-pg-recorddelivery-cross-person", () => {
    { const source = readFileSync(new URL("../src/pg-store.ts", import.meta.url), "utf8"); expect(source).toContain("where id = any(${ids}) and person_id = ${d.personId} and notified_at is null"); }
    { expect(source).toContain("recordDeliveryIn"); }
  });
});
