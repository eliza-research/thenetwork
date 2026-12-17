import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-catch-a-film-see-a-show", () => {
  test("sim-classify-catch-a-film-see-a-show", () => {
    expect(classifyMessage("catch a film saturday Saturday?")).toBe("proposal"); expect(classifyMessage("see a show friday Saturday?")).toBe("proposal"); expect(classifyMessage("from Casey: catch a film saturday Saturday?")).toBe("relay");
    expect(classifyMessage("don't catch a film saturday")).toBe("info"); expect(classifyMessage("don't want to catch a film saturday")).toBe("info"); expect(classifyMessage("can't wait to see a show friday")).toBe("proposal"); expect(classifyMessage("won't ever see a show friday")).toBe("info"); expect(classifyMessage("can't really catch a film saturday")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
