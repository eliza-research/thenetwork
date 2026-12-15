import { describe, expect, test } from "vitest";
import { CONNECTION } from "../src/outreach.ts";

describe("net-connection-hook-loop", () => {
  test("net-connection-hook-loop", () => {
    expect(CONNECTION.test("I can hook you up with Ana")).toBe(true);
    expect(CONNECTION.test("let me loop you in with Ben")).toBe(true);
    expect(CONNECTION.test("the weather is nice today")).toBe(false);
  });
});
