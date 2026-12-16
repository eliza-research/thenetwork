import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-shall-we-meet-get-together", () => {
  test("sim-classify-shall-we-meet-get-together", () => {
    expect(classifyMessage("shall we meet Saturday?")).toBe("proposal"); expect(classifyMessage("should we get together Saturday?")).toBe("proposal"); expect(classifyMessage("want to get together Saturday?")).toBe("proposal");
    expect(classifyMessage("dont want to get together")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
