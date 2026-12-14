import { describe, expect, test } from "vitest";
import { fromLocal, localParts } from "../src/time.ts";

describe("core-fromlocal-two-digit-year", () => {
  test("core-fromlocal-two-digit-year", () => {
    const ts = fromLocal(99, 6, 15, 12, "UTC"); expect(localParts(ts, "UTC").year).toBe(99); expect(new Date(ts).getUTCFullYear()).toBe(99);
    const modern = fromLocal(2026, 6, 15, 12, "UTC"); expect(new Date(modern).toISOString()).toBe("2026-06-15T12:00:00.000Z");
  });
});
