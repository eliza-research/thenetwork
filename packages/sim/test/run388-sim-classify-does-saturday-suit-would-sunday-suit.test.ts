import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-does-saturday-suit-would-sunday-suit", () => {
  test("sim-classify-does-saturday-suit-would-sunday-suit", () => {
    expect(classifyMessage("does Saturday suit?")).toBe("scheduling"); expect(classifyMessage("would Sunday suit?")).toBe("scheduling");
    expect(classifyMessage("which day works?")).toBe("scheduling"); expect(classifyMessage("Saturday suits me")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
