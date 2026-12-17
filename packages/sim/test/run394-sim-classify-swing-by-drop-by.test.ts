import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-swing-by-drop-by", () => {
  test("sim-classify-swing-by-drop-by", () => {
    expect(classifyMessage("swing by the studio Saturday?")).toBe("proposal"); expect(classifyMessage("drop by the workshop Saturday?")).toBe("proposal"); expect(classifyMessage("from Casey: swing by the studio Saturday?")).toBe("relay");
    expect(classifyMessage("don't swing by the studio")).toBe("info"); expect(classifyMessage("won't ever drop by the workshop")).toBe("info"); expect(classifyMessage("can't really swing by the studio")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
