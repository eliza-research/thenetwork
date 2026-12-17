import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-would-tuesday-suit-you", () => {
  test("sim-classify-would-tuesday-suit-you", () => {
    expect(classifyMessage("would tuesday suit you?")).toBe("scheduling"); expect(classifyMessage("would thursday suit you?")).toBe("scheduling"); expect(classifyMessage("from Casey: would tuesday suit you?")).toBe("relay");
    expect(classifyMessage("which day works?")).toBe("scheduling"); expect(classifyMessage("tuesday suits me")).toBe("info"); expect(classifyMessage("friday's cake is ready")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
