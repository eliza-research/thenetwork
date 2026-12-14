import { describe, expect, test } from "vitest";
import { GATEWAY_WAITING, WAITING } from "../src/outbound-queue.ts";

describe("waiting statuses", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(WAITING)).toBe(true);
    expect(Object.isFrozen(GATEWAY_WAITING)).toBe(true);
  });
});
