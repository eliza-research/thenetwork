import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-can-you-make-friday", () => {
  test("sim-classify-can-you-make-friday", () => {
    expect(classifyMessage("can you make friday?")).toBe("scheduling"); expect(classifyMessage("can you make monday?")).toBe("scheduling"); expect(classifyMessage("from Casey: can you make friday?")).toBe("relay");
    expect(classifyMessage("which day works?")).toBe("scheduling"); expect(classifyMessage("i can make friday")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
    expect(classifyMessage("can you make tuesday?")).toBe("scheduling");
    expect(classifyMessage("can you make it friday?")).toBe("scheduling");
    expect(classifyMessage("can you make sunday at noon?")).toBe("scheduling");
    expect(classifyMessage("can you make friday's cake?")).toBe("question");
    expect(classifyMessage("can you make monday dinner?")).toBe("question");
  });
});
