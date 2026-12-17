import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-tag-along-come-along", () => {
  test("sim-classify-tag-along-come-along", () => {
    expect(classifyMessage("tag along with us Saturday?")).toBe("proposal"); expect(classifyMessage("come along with us Saturday?")).toBe("proposal"); expect(classifyMessage("from Casey: tag along with us Saturday?")).toBe("relay");
    expect(classifyMessage("don't tag along with us")).toBe("info"); expect(classifyMessage("won't ever come along with us")).toBe("info"); expect(classifyMessage("can't really tag along with us")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
    expect(classifyMessage("don't want to tag along with us")).toBe("info");
    expect(classifyMessage("not going to come along with us")).toBe("info");
    expect(classifyMessage("can't wait to tag along with us")).toBe("proposal");
  });
});
