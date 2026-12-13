import { describe, expect, test } from "vitest";
import { MockStateRegistry } from "../src/state.ts";

describe("MockStateRegistry.reset session id", () => {
  test("a padded id resets the trimmed session", () => {
    const registry = new MockStateRegistry({ seed: 1 });
    const before = registry.session("x");
    const fresh = registry.reset({ sessionId: " x " });
    expect(fresh).not.toBe(before);
    expect(registry.session("x")).toBe(fresh);
    expect(registry.listSessions()).toEqual(["x"]);
  });
});
