import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-come-along-to-come-with-us-to", () => {
  test("sim-classify-come-along-to-come-with-us-to", () => {
    expect(classifyMessage("come along to the market Saturday?")).toBe("proposal"); expect(classifyMessage("come with us to the park Saturday?")).toBe("proposal");
    expect(classifyMessage("don't come along to the market")).toBe("info"); expect(classifyMessage("never come with us to the park")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
