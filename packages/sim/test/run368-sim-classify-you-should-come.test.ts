import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-you-should-come", () => {
  test("sim-classify-you-should-come", () => {
    expect(classifyMessage("You should come Saturday")).toBe("proposal"); expect(classifyMessage("Hope you can make it Saturday")).toBe("proposal");
    expect(classifyMessage("Want to meet Saturday")).toBe("proposal"); expect(classifyMessage("Coffee is nice")).toBe("info");
  });
});
