import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-status-pending-accepted", () => {
  test("bloo-status-pending-accepted", () => {
    expect(toStatus("pending", "failed")).toBe("queued");
    expect(toStatus("accepted", "failed")).toBe("queued");
    expect(toStatus("delivered", "failed")).toBe("delivered");
  });
});
