import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, BlooioClient } from "../src/blooio/client.ts";

describe("bloo-status-undelivered-bounced", () => {
  test("bloo-status-undelivered-bounced", () => {
    expect(toStatus("undelivered")).toBe("failed");
    expect(toStatus("bounced")).toBe("failed");
    expect(toStatus("delivered")).toBe("delivered");
  });
});
