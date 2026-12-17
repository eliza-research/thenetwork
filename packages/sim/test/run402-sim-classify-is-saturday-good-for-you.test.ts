import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-is-saturday-good-for-you", () => {
  test("sim-classify-is-saturday-good-for-you", () => {
    expect(classifyMessage("is saturday good for you?")).toBe("scheduling"); expect(classifyMessage("is sunday good for you?")).toBe("scheduling"); expect(classifyMessage("from Casey: is saturday good for you?")).toBe("relay");
    expect(classifyMessage("which day works?")).toBe("scheduling"); expect(classifyMessage("saturday is good for me")).toBe("info"); expect(classifyMessage("friday's cake is ready")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
