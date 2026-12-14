import { describe, expect, test } from "vitest";
import { sanitizeValue } from "../src/traffic.ts";

describe("mock-traffic-secret-keys", () => {
  test("mock-traffic-secret-keys", () => {
    expect(sanitizeValue({ auth: "x", session: "y", signature: "z", author: "maya" })).toEqual({ auth: "[redacted]", session: "[redacted]", signature: "[redacted]", author: "maya" });
  });
});
