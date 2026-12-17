import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-can-you-make-saturday", () => {
  test("sim-classify-can-you-make-saturday", () => {
    expect(classifyMessage("can you make saturday?")).toBe("scheduling"); expect(classifyMessage("can you make sunday?")).toBe("scheduling"); expect(classifyMessage("from Casey: can you make saturday?")).toBe("relay");
    expect(classifyMessage("which day works?")).toBe("scheduling"); expect(classifyMessage("i can make saturday")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
    expect(classifyMessage("can you make Saturday's cake?")).toBe("question");
    expect(classifyMessage("can you make Sunday dinner?")).toBe("question");
    expect(classifyMessage("can you make saturday at noon?")).toBe("scheduling");
    expect(classifyMessage("can you make sunday")).toBe("scheduling");
  });
});
