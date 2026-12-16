import { describe, expect, test } from "vitest";
import { classifyMessage, firstPerson } from "../src/agent/policy.ts";

describe("sim-classify-come-along-fancy-joining", () => {
  test("sim-classify-come-along-fancy-joining", () => {
    expect(classifyMessage("come along on Saturday")).toBe("proposal"); expect(classifyMessage("fancy joining us Saturday?")).toBe("proposal"); expect(classifyMessage("fancy a coffee?")).toBe("proposal"); expect(classifyMessage("come along, see you there")).toBe("proposal");
    expect(classifyMessage("see you Saturday")).toBe("reminder"); expect(classifyMessage("coffee is at noon")).toBe("info");
    expect(classifyMessage("don't fancy a coffee")).toBe("info"); expect(classifyMessage("never fancy joining")).toBe("info"); expect(classifyMessage("things come along nicely")).toBe("info");
  });
});
