import { describe, expect, test } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";

describe("bloo-status-completed-complete", () => {
  test("bloo-status-completed-complete", () => {
    expect(toStatus("completed", "queued")).toBe("delivered");
    expect(toStatus("complete", "queued")).toBe("delivered");
    expect(toStatus("delivered", "queued")).toBe("delivered");
  });
});
