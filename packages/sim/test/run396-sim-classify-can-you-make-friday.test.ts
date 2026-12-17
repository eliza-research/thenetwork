import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-can-you-make-friday", () => {
  test("sim-classify-can-you-make-friday", () => {
    expect(classifyMessage("can you make friday?")).toBe("scheduling"); expect(classifyMessage("can you make monday?")).toBe("scheduling"); expect(classifyMessage("from Casey: can you make friday?")).toBe("relay");
    expect(classifyMessage("which day works?")).toBe("scheduling"); expect(classifyMessage("i can make friday")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
