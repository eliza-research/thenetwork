import { describe, expect, test } from "vitest";
import { JsonlCapitalStore } from "../src/store.ts";

describe("cap-store-blank-path", () => {
  test("cap-store-blank-path", () => {
    expect(() => new JsonlCapitalStore("")).toThrow(/blank/); expect(() => new JsonlCapitalStore("  ")).toThrow(/blank/);
    expect(new JsonlCapitalStore("/tmp/capital-run330.jsonl").path).toBe("/tmp/capital-run330.jsonl");
  });
});
