import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-care-to-join-up-for-joining", () => {
  test("sim-classify-care-to-join-up-for-joining", () => {
    expect(classifyMessage("care to join us Saturday?")).toBe("proposal"); expect(classifyMessage("up for joining Saturday?")).toBe("proposal");
    expect(classifyMessage("dont care to join")).toBe("info"); expect(classifyMessage("not up for joining")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
