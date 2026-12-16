import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("notify-pg-adddelivered-uppercase-ntf", () => {
  test("notify-pg-adddelivered-uppercase-ntf", () => {
    const source = readFileSync(new URL("../src/pg-store.ts", import.meta.url), "utf8"); expect(source).toContain("d.deliveryId.trim().toLowerCase().startsWith(\"ntf_\")");
    expect(source).toContain("addDelivered");
  });
});
