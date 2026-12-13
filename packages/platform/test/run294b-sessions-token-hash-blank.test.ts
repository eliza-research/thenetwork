import { describe, expect, test } from "vitest";
import { tokenHash } from "../src/sessions.ts";

describe("tokenHash blank inputs", () => {
  test("a blank token or secret throws, real inputs hash stably", () => {
    expect(() => tokenHash("", "synthetic-unit-secret")).toThrow(/non-blank/);
    expect(() => tokenHash("  ", "synthetic-unit-secret")).toThrow(/non-blank/);
    expect(() => tokenHash("token", "")).toThrow(/non-blank/);
    expect(() => tokenHash("token", "   ")).toThrow(/non-blank/);
    expect(tokenHash("token", "synthetic-unit-secret")).toBe(tokenHash("token", "synthetic-unit-secret"));
    expect(tokenHash("token", "synthetic-unit-secret")).not.toBe(tokenHash("other", "synthetic-unit-secret"));
  });
});
