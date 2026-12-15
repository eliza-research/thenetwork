import { describe, expect, test } from "vitest";
import { appAtPath } from "../src/apps.ts";

describe("mcp-app-at-path-query", () => {
  test("mcp-app-at-path-query", () => {
    expect(appAtPath("ntwrk", "/mcp?session=abc")).toEqual({ app: "ntwrk", surface: "full" });
    expect(appAtPath("ntwrk", "/mcp#frag")).toEqual({ app: "ntwrk", surface: "full" });
    expect(appAtPath("ntwrk", "/other?x=1")).toBeUndefined();
  });
});
