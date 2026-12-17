import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-does-saturday-suit-you", () => {
  test("sim-classify-does-saturday-suit-you", () => {
    expect(classifyMessage("does saturday suit you?")).toBe("scheduling"); expect(classifyMessage("does sunday suit you?")).toBe("scheduling"); expect(classifyMessage("from Casey: does saturday suit you?")).toBe("relay");
    expect(classifyMessage("which day works?")).toBe("scheduling"); expect(classifyMessage("saturday suits me")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
