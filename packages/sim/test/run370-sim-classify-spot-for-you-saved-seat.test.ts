import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-spot-for-you-saved-seat", () => {
  test("sim-classify-spot-for-you-saved-seat", () => {
    expect(classifyMessage("there is a spot for you")).toBe("proposal"); expect(classifyMessage("we saved you a seat")).toBe("proposal");
    expect(classifyMessage("want to meet saturday")).toBe("proposal"); expect(classifyMessage("coffee saturday")).toBe("info");
  });
});
