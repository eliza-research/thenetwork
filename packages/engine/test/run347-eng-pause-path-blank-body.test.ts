import { describe, expect, test } from "vitest";
import { PAUSE_PATH, withPausePath } from "../src/attention.ts";

describe("eng-pause-path-blank-body", () => {
  test("eng-pause-path-blank-body", () => {
    expect(withPausePath("   ")).toBe(PAUSE_PATH);
    expect(withPausePath("Hello")).toBe(`Hello ${PAUSE_PATH}`);
    expect(withPausePath("Reply STOP to end")).toBe("Reply STOP to end");
  });
  test("run350 follow-up", () => {
    expect(withPausePath("  Hello  ")).toBe(`Hello ${PAUSE_PATH}`);
    expect(withPausePath("  Reply STOP to end  ")).toBe("Reply STOP to end");
  });
});

