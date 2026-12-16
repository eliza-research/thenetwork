import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-which-weekend-what-weekend", () => {
  test("sim-classify-which-weekend-what-weekend", () => {
    expect(classifyMessage("which weekend works?")).toBe("scheduling"); expect(classifyMessage("what weekend suits you?")).toBe("scheduling");
    expect(classifyMessage("which day works?")).toBe("scheduling"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
