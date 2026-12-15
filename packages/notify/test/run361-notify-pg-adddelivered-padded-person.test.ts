import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("notify-pg-adddelivered-padded-person", () => {
  test("notify-pg-adddelivered-padded-person", () => {
    { const source = readFileSync(new URL("../src/pg-store.ts", import.meta.url), "utf8"); expect(source).toContain("deliveredPerson"); }
    { expect(source).toContain("addDelivered"); }
  });
});
