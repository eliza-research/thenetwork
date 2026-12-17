import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-what-about-friday-evening", () => {
  test("sim-classify-what-about-friday-evening", () => {
    expect(classifyMessage("what about friday evening?")).toBe("scheduling"); expect(classifyMessage("what about monday evening?")).toBe("scheduling"); expect(classifyMessage("from Casey: what about friday evening?")).toBe("relay");
    expect(classifyMessage("which day works?")).toBe("scheduling"); expect(classifyMessage("friday evening is quiet")).toBe("info"); expect(classifyMessage("friday's cake is ready")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
