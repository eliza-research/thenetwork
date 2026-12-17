import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-stroll-pier-walk-dog", () => {
  test("sim-classify-stroll-pier-walk-dog", () => {
    expect(classifyMessage("stroll the pier with us Saturday?")).toBe("proposal"); expect(classifyMessage("walk the dog with us Saturday?")).toBe("proposal"); expect(classifyMessage("from Casey: stroll the pier with us Saturday?")).toBe("relay");
    expect(classifyMessage("don't stroll the pier with us")).toBe("info"); expect(classifyMessage("won't ever walk the dog with us")).toBe("info"); expect(classifyMessage("can't really stroll the pier with us")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
    expect(classifyMessage("don't want to stroll the pier with us")).toBe("info");
    expect(classifyMessage("not going to walk the dog with us")).toBe("info");
    expect(classifyMessage("can't wait to stroll the pier with us")).toBe("proposal");
  });
});
