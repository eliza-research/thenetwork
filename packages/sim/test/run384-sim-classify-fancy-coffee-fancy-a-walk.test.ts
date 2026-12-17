import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-fancy-coffee-fancy-a-walk", () => {
  test("sim-classify-fancy-coffee-fancy-a-walk", () => {
    expect(classifyMessage("fancy coffee Saturday?")).toBe("proposal"); expect(classifyMessage("fancy a walk Saturday?")).toBe("proposal");
    expect(classifyMessage("don't fancy coffee")).toBe("info"); expect(classifyMessage("never fancy a walk")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
    expect(classifyMessage("I don't really fancy coffee")).toBe("info"); expect(classifyMessage("never really fancy a walk")).toBe("info");
  });
});
