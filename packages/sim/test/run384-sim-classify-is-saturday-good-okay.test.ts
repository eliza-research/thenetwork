import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-is-saturday-good-okay", () => {
  test("sim-classify-is-saturday-good-okay", () => {
    expect(classifyMessage("is Saturday good?")).toBe("scheduling"); expect(classifyMessage("is Sunday okay?")).toBe("scheduling");
    expect(classifyMessage("which day works?")).toBe("scheduling"); expect(classifyMessage("Saturday is good")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
