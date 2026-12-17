import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-pop-by-stop-by", () => {
  test("sim-classify-pop-by-stop-by", () => {
    expect(classifyMessage("pop by the studio Saturday?")).toBe("proposal"); expect(classifyMessage("stop by the workshop Saturday?")).toBe("proposal"); expect(classifyMessage("from Casey: pop by the studio Saturday?")).toBe("relay");
    expect(classifyMessage("don't pop by the studio")).toBe("info"); expect(classifyMessage("don't want to pop by the studio")).toBe("info"); expect(classifyMessage("can't wait to stop by the workshop")).toBe("proposal"); expect(classifyMessage("won't ever stop by the workshop")).toBe("info"); expect(classifyMessage("can't really pop by the studio")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
    expect(classifyMessage("didn't pop by the studio")).toBe("info"); expect(classifyMessage("I won't be able to stop by the workshop")).toBe("info"); expect(classifyMessage("can't wait to stop by the workshop")).toBe("proposal");
  });
});
