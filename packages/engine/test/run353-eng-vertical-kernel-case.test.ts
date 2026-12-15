import { describe, expect, test } from "vitest";
import { verticalKernelFor } from "../src/status.ts";

describe("eng-vertical-kernel-case", () => {
  test("eng-vertical-kernel-case", () => {
    expect(verticalKernelFor(" Dating ").appId).toBe("slop");
    expect(verticalKernelFor("BUSINESS").appId).toBe("peon");
    expect(verticalKernelFor("ntwrk").appId).toBe("ntwrk");
  });
});
