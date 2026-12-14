import { describe, expect, test } from "vitest";
import { WAITING, GATEWAY_WAITING } from "../src/outbound-queue.ts";

describe("blooio-waiting-statuses-frozen", () => {
  test("blooio-waiting-statuses-frozen", () => {
    expect(() => (WAITING as string[]).push("bogus")).toThrow(); expect(WAITING).not.toContain("bogus"); expect(() => (GATEWAY_WAITING as string[]).push("bogus")).toThrow();
    expect(WAITING).toContain("pending"); expect(GATEWAY_WAITING).toEqual(["collected", "send_unknown"]);
  });
});
