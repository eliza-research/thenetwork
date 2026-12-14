import { describe, expect, test } from "vitest";
import { MockStateRegistry } from "../src/state.ts";

describe("mock-registry-reset-blank-session", () => {
  test("mock-registry-reset-blank-session", () => {
    const registry = new MockStateRegistry();
    const fresh = registry.reset({ sessionId: "  " });
    expect(fresh.sessionId).toBe("default");
    expect(registry.listSessions()).toEqual(["default"]);
  });
});
