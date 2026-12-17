import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-is-saturday-fine-sunday-suitable", () => {
  test("sim-classify-is-saturday-fine-sunday-suitable", () => {
    expect(classifyMessage("is Saturday fine?")).toBe("scheduling"); expect(classifyMessage("is Sunday suitable?")).toBe("scheduling");
    expect(classifyMessage("which day works?")).toBe("scheduling"); expect(classifyMessage("Saturday is fine")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
