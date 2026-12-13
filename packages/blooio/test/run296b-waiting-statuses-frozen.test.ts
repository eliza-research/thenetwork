import { describe, expect, test } from "vitest";
import { GATEWAY_WAITING, WAITING, gatewayReceiptMoves } from "../src/outbound-queue.ts";

describe("waiting status lists are frozen", () => {
  test("emptying the exports does not stop gateway receipt moves", () => {
    expect(Object.isFrozen(WAITING)).toBe(true);
    expect(Object.isFrozen(GATEWAY_WAITING)).toBe(true);
    expect(() => { (GATEWAY_WAITING as string[]).length = 0; }).toThrow();
    expect(() => { (WAITING as string[]).splice(0, WAITING.length); }).toThrow();
    expect([...GATEWAY_WAITING]).toEqual(["collected", "send_unknown"]);
    expect(WAITING).toContain("pending");
    const moved = ["accepted", "unknown", "rejected"].flatMap(o => gatewayReceiptMoves(o as never));
    expect(moved).toContain("collected");
  });
});
