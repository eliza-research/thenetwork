import { describe, expect, test } from "vitest";
import { toMcpAppId } from "../src/apps.ts";

describe("mcp dev server --app", () => {
  test("accepts the internal app ids", () => {
    expect(toMcpAppId("ntwrk")).toBe("ntwrk");
    expect(toMcpAppId("love")).toBe("love");
    expect(toMcpAppId("career")).toBe("career");
    expect(toMcpAppId("friendship")).toBe("friendship");
  });

  test("accepts the public app ids the error message names", () => {
    expect(toMcpAppId("slop")).toBe("love");
    expect(toMcpAppId("peon")).toBe("career");
    expect(toMcpAppId("friends")).toBe("friendship");
  });

  test("rejects anything else", () => {
    expect(toMcpAppId("bogus")).toBeUndefined();
    expect(toMcpAppId("")).toBeUndefined();
    expect(toMcpAppId(undefined)).toBeUndefined();
  });
});
