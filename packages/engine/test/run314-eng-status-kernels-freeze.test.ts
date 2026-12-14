import { describe, expect, test } from "vitest";
import { VERTICAL_KERNELS, verticalKernelFor } from "../src/status.ts";

describe("eng-status-kernels-freeze", () => {
  test("eng-status-kernels-freeze", () => {
    expect(Object.isFrozen(VERTICAL_KERNELS)).toBe(true);
    expect(Object.isFrozen(verticalKernelFor("dating").D)).toBe(true);
    expect(verticalKernelFor("dating").appId).toBe("slop");
  });
});
