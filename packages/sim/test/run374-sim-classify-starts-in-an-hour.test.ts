import { describe, expect, test } from "vitest";
import { classifyMessage, firstPerson } from "../src/agent/policy.ts";

describe("sim-classify-starts-in-an-hour", () => {
  test("sim-classify-starts-in-an-hour", () => {
    expect(classifyMessage("starts in an hour, coffee at noon")).toBe("reminder"); expect(classifyMessage("about to start, coffee at noon")).toBe("reminder");
    expect(classifyMessage("see you Saturday")).toBe("reminder"); expect(classifyMessage("coffee is at noon")).toBe("info");
    expect(classifyMessage("about to startup the club")).toBe("info");
    expect(classifyMessage("starts in an hourglass exhibit")).toBe("info");
  });
});
