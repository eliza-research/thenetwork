import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-head-out-venture-out", () => {
  test("sim-classify-head-out-venture-out", () => {
    expect(classifyMessage("head out with us Saturday?")).toBe("proposal"); expect(classifyMessage("venture out with us Saturday?")).toBe("proposal"); expect(classifyMessage("from Casey: head out with us Saturday?")).toBe("relay");
    expect(classifyMessage("don't head out with us")).toBe("info"); expect(classifyMessage("won't ever venture out with us")).toBe("info"); expect(classifyMessage("can't really head out with us")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
    expect(classifyMessage("don't want to head out with us")).toBe("info");
    expect(classifyMessage("not going to venture out with us")).toBe("info");
    expect(classifyMessage("can't wait to head out with us")).toBe("proposal");
  });
});
