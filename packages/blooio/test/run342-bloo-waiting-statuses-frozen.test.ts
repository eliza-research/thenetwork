import { describe, expect, test } from "vitest";
import { GATEWAY_WAITING, WAITING } from "../src/outbound-queue.ts";

describe("bloo-waiting-statuses-frozen", () => {
  test("bloo-waiting-statuses-frozen", () => {
    expect(Object.isFrozen(WAITING)).toBe(true);
    expect(Object.isFrozen(GATEWAY_WAITING)).toBe(true);
    expect(WAITING).toContain("pending");
  });
});
