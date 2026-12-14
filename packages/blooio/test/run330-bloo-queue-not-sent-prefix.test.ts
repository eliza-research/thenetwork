import { describe, expect, test } from "vitest";
import { NOT_SENT } from "../src/outbound-queue.ts";

describe("bloo-queue-not-sent-prefix", () => {
  test("bloo-queue-not-sent-prefix", () => {
    expect(NOT_SENT.test("failedunknown")).toBe(false); expect(NOT_SENT.test("refusedXYZ")).toBe(false);
    expect(NOT_SENT.test("failed")).toBe(true); expect(NOT_SENT.test("failed_permanent")).toBe(true); expect(NOT_SENT.test("failed_unknown")).toBe(false);
  });
});
