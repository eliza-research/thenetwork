import { describe, expect, it } from "vitest";
import { NOT_SENT } from "../src/outbound-queue.ts";
describe("NOT_SENT statuses", () => {
  it("matches whole status words case-insensitively", () => {
    expect(NOT_SENT.test("failedx")).toBe(false);
    expect(NOT_SENT.test("Failed")).toBe(true);
    expect(NOT_SENT.test("failed_unknown")).toBe(false);
    expect(NOT_SENT.test("refused_held")).toBe(true);
    expect(NOT_SENT.test("delivered")).toBe(false);
  });
});
