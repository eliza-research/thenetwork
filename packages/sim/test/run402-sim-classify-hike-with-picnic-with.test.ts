import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-hike-with-picnic-with", () => {
  test("sim-classify-hike-with-picnic-with", () => {
    expect(classifyMessage("hike with us saturday Saturday?")).toBe("proposal"); expect(classifyMessage("picnic with us sunday Saturday?")).toBe("proposal"); expect(classifyMessage("from Casey: hike with us saturday Saturday?")).toBe("relay");
    expect(classifyMessage("don't hike with us saturday")).toBe("info"); expect(classifyMessage("don't want to hike with us saturday")).toBe("info"); expect(classifyMessage("can't wait to picnic with us sunday")).toBe("proposal"); expect(classifyMessage("won't ever picnic with us sunday")).toBe("info"); expect(classifyMessage("can't really hike with us saturday")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
    expect(classifyMessage("I won't be able to hike with us saturday")).toBe("info"); expect(classifyMessage("not able to picnic with us sunday")).toBe("info");
  });
});
