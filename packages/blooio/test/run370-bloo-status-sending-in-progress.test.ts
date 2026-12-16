import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-status-sending-in-progress", () => {
  test("bloo-status-sending-in-progress", () => {
    expect(toStatus("sending", "queued")).toBe("sent");
    expect(toStatus("in_progress", "queued")).toBe("sent");
    expect(toStatus("delivered", "queued")).toBe("delivered");
  });
});
