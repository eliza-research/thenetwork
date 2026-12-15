import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("notify-pg-adddelivered-collision", () => {
  test("notify-pg-adddelivered-collision", () => {
    { const source = readFileSync(new URL("../src/pg-store.ts", import.meta.url), "utf8"); expect(source).toContain("delivery id already recorded"); }
    { expect(source).toContain("addDelivered"); }
  });
});
