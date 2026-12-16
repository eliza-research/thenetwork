import { describe, expect, test } from "vitest";
import { classifyMessage, firstPerson } from "../src/agent/policy.ts";

describe("sim-classify-come-with-us-tag-along", () => {
  test("sim-classify-come-with-us-tag-along", () => {
    expect(classifyMessage("come with us on Saturday")).toBe("proposal"); expect(classifyMessage("tag along on Saturday")).toBe("proposal"); expect(classifyMessage("join me for coffee")).toBe("proposal"); expect(classifyMessage("see you there, come with us")).toBe("proposal");
    expect(classifyMessage("want to meet Saturday")).toBe("proposal"); expect(classifyMessage("see you Saturday")).toBe("reminder"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
