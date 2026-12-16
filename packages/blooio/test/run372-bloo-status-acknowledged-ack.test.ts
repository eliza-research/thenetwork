import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-status-acknowledged-ack", () => {
  test("bloo-status-acknowledged-ack", () => {
    expect(toStatus("acknowledged", "queued")).toBe("delivered");
    expect(toStatus("ack", "queued")).toBe("delivered");
    expect(toStatus("delivered", "queued")).toBe("delivered");
  });
});
