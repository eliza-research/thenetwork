import { describe, expect, test } from "vitest";
import { CONNECTION } from "../src/outreach.ts";

describe("net-connection-connect-me", () => {
  test("net-connection-connect-me", () => {
    expect(CONNECTION.test("I can connect me with Ana")).toBe(true);
    expect(CONNECTION.test("connect us with Ana")).toBe(true);
    expect(CONNECTION.test("the wifi will connect soon")).toBe(false);
  });
});
