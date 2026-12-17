import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-keen-to-join-keen-for-a-walk", () => {
  test("sim-classify-keen-to-join-keen-for-a-walk", () => {
    expect(classifyMessage("keen to join Saturday?")).toBe("proposal"); expect(classifyMessage("keen for a walk Saturday?")).toBe("proposal");
    expect(classifyMessage("not keen to join")).toBe("info"); expect(classifyMessage("never keen for a walk")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
