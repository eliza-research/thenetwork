import { describe, expect, test } from "vitest";
import { NOT_SENT } from "../src/outbound-queue.ts";

describe("not-sent statuses", () => {
  test("a not-sent status reads the same in any case", () => {
    expect(NOT_SENT.test("Failed")).toBe(true);
    expect(NOT_SENT.test("REFUSED")).toBe(true);
    expect(NOT_SENT.test("Dropped")).toBe(true);
  });

  test("failed_unknown keeps its slot in any case", () => {
    expect(NOT_SENT.test("failed_unknown")).toBe(false);
    expect(NOT_SENT.test("FAILED_UNKNOWN")).toBe(false);
    expect(NOT_SENT.test("delivered")).toBe(false);
  });
});
