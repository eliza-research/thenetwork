import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-status-error-failure", () => {
  test("bloo-status-error-failure", () => {
    expect(toStatus("error")).toBe("failed");
    expect(toStatus("failure")).toBe("failed");
    expect(toStatus("delivered")).toBe("delivered");
  });
});
