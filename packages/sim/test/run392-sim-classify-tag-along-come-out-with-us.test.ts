import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-tag-along-come-out-with-us", () => {
  test("sim-classify-tag-along-come-out-with-us", () => {
    expect(classifyMessage("tag along to the market Saturday?")).toBe("proposal"); expect(classifyMessage("come out with us Saturday?")).toBe("proposal");
    expect(classifyMessage("don't tag along to the market")).toBe("info"); expect(classifyMessage("never come out with us")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
    expect(classifyMessage("we won't tag along to the market")).toBe("info");
    expect(classifyMessage("don't ever come out with us")).toBe("info");
    expect(classifyMessage("we can't tag along to the market")).toBe("info");
    expect(classifyMessage("we shouldn't come out with us")).toBe("info");
  });
});
