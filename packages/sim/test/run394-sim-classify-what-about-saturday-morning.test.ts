import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-what-about-saturday-morning", () => {
  test("sim-classify-what-about-saturday-morning", () => {
    expect(classifyMessage("what about saturday morning?")).toBe("scheduling"); expect(classifyMessage("what about sunday morning?")).toBe("scheduling"); expect(classifyMessage("from Casey: what about saturday morning?")).toBe("relay");
    expect(classifyMessage("which day works?")).toBe("scheduling"); expect(classifyMessage("saturday morning is quiet")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
