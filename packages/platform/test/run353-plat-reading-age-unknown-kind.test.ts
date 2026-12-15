import { describe, expect, test } from "vitest";
import { readingAge } from "../src/age.ts";

describe("plat-reading-age-unknown-kind", () => {
  test("plat-reading-age-unknown-kind", () => {
    expect(Number.isNaN(readingAge({ kind: "guess", birthDate: 20000101 } as never, Date.UTC(2026, 0, 1)))).toBe(true);
    expect(readingAge({ kind: "age", age: 30 }, Date.UTC(2026, 0, 1))).toBe(30);
  });
});
