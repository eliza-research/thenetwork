import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-walk-with-run-with", () => {
  test("sim-classify-walk-with-run-with", () => {
    expect(classifyMessage("walk with us saturday Saturday?")).toBe("proposal"); expect(classifyMessage("run with us sunday Saturday?")).toBe("proposal"); expect(classifyMessage("from Casey: walk with us saturday Saturday?")).toBe("relay");
    expect(classifyMessage("don't walk with us saturday")).toBe("info"); expect(classifyMessage("don't want to walk with us saturday")).toBe("info"); expect(classifyMessage("can't wait to run with us sunday")).toBe("proposal"); expect(classifyMessage("won't ever run with us sunday")).toBe("info"); expect(classifyMessage("can't really walk with us saturday")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
