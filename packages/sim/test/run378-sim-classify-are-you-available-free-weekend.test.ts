import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-are-you-available-free-weekend", () => {
  test("sim-classify-are-you-available-free-weekend", () => {
    expect(classifyMessage("are you available Saturday?")).toBe("scheduling"); expect(classifyMessage("free this weekend?")).toBe("scheduling");
    expect(classifyMessage("when are you free?")).toBe("scheduling"); expect(classifyMessage("not available Saturday")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
