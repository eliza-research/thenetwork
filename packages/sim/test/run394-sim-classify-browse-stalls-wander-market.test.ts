import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-browse-stalls-wander-market", () => {
  test("sim-classify-browse-stalls-wander-market", () => {
    expect(classifyMessage("browse the stalls with us Saturday?")).toBe("proposal"); expect(classifyMessage("wander the market with us Saturday?")).toBe("proposal"); expect(classifyMessage("from Casey: browse the stalls with us Saturday?")).toBe("relay");
    expect(classifyMessage("don't browse the stalls with us")).toBe("info"); expect(classifyMessage("won't ever wander the market with us")).toBe("info"); expect(classifyMessage("can't really browse the stalls with us")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
