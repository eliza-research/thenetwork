import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-meet-up-for-get-together-for", () => {
  test("sim-classify-meet-up-for-get-together-for", () => {
    expect(classifyMessage("meet up for coffee Saturday?")).toBe("proposal"); expect(classifyMessage("get together for a walk Saturday?")).toBe("proposal");
    expect(classifyMessage("don't meet up for coffee")).toBe("info"); expect(classifyMessage("never get together for coffee")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
