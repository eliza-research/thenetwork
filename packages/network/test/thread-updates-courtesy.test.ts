import { describe, expect, test } from "vitest";
import { threadUpdateRequested } from "../service/thread-updates.ts";

describe("thread update courtesy", () => {
  test("please, thanks and a final mark keep the updates command", () => {
    expect(threadUpdateRequested("updates please")).toBe(true);
    expect(threadUpdateRequested("updates.")).toBe(true);
    expect(threadUpdateRequested("please updates")).toBe(true);
    expect(threadUpdateRequested("updates")).toBe(true);
    expect(threadUpdateRequested("update my address")).toBe(false);
  });
});
