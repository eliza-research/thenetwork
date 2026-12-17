import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-does-friday-suit-you", () => {
  test("sim-classify-does-friday-suit-you", () => {
    expect(classifyMessage("does friday suit you?")).toBe("scheduling"); expect(classifyMessage("does monday suit you?")).toBe("scheduling"); expect(classifyMessage("from Casey: does friday suit you?")).toBe("relay");
    expect(classifyMessage("which day works?")).toBe("scheduling"); expect(classifyMessage("friday suits me")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
