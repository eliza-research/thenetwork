import { describe, expect, test } from "vitest";
import { CONNECTION } from "../src/outreach.ts";

describe("connection put us in touch", () => {
  test("put us in touch and connect us are connection copy", () => {
    expect(CONNECTION.test("Put us in touch")).toBe(true);
    expect(CONNECTION.test("Connect us")).toBe(true);
    expect(CONNECTION.test("Put you in touch")).toBe(true);
  });
});
