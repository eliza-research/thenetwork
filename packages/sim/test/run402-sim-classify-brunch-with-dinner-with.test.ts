import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-brunch-with-dinner-with", () => {
  test("sim-classify-brunch-with-dinner-with", () => {
    expect(classifyMessage("brunch with us sunday Saturday?")).toBe("proposal"); expect(classifyMessage("dinner with us friday Saturday?")).toBe("proposal"); expect(classifyMessage("from Casey: brunch with us sunday Saturday?")).toBe("relay");
    expect(classifyMessage("don't brunch with us sunday")).toBe("info"); expect(classifyMessage("don't want to brunch with us sunday")).toBe("info"); expect(classifyMessage("can't wait to dinner with us friday")).toBe("proposal"); expect(classifyMessage("won't ever dinner with us friday")).toBe("info"); expect(classifyMessage("can't really brunch with us sunday")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
