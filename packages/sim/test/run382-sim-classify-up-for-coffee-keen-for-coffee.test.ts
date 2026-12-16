import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-up-for-coffee-keen-for-coffee", () => {
  test("sim-classify-up-for-coffee-keen-for-coffee", () => {
    expect(classifyMessage("up for coffee Saturday?")).toBe("proposal"); expect(classifyMessage("keen for coffee Saturday?")).toBe("proposal");
    expect(classifyMessage("not up for coffee")).toBe("info"); expect(classifyMessage("not keen for coffee")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
    expect(classifyMessage("not really up for coffee")).toBe("info");
    expect(classifyMessage("aren't up for coffee")).toBe("info");
  });
});
