import { describe, expect, test } from "vitest";
import { isPrivateApp, PRIVATE_APPS } from "../src/apps.ts";

describe("private apps are immutable", () => {
  test("slop cannot be un-privated through the export", () => {
    expect(() => (PRIVATE_APPS as Set<string>).delete("slop")).toThrow();
    expect(() => (PRIVATE_APPS as Set<string>).add("ntwrk")).toThrow();
    expect(isPrivateApp("slop")).toBe(true);
    expect(isPrivateApp("ntwrk")).toBe(false);
  });
});
