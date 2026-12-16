import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-status-in-transit", () => {
  test("bloo-status-in-transit", () => {
    expect(toStatus("in_transit", "failed")).toBe("sent");
    expect(toStatus("dispatched", "failed")).toBe("sent");
    expect(toStatus("delivered", "failed")).toBe("delivered");
  });
});
