import { describe, expect, test } from "vitest";
import { createSessionState, DEFAULT_MOCK_EPOCH_MS, MockStateRegistry } from "../src/state.ts";

describe("mock state seed/start finiteness", () => {
  test("registry constructor defaults a non-finite seed and start", () => {
    const registry = new MockStateRegistry({ seed: NaN, startMs: NaN });
    const state = registry.session("s1");
    expect(state.seed).toBe(1);
    expect(state.startMs).toBe(DEFAULT_MOCK_EPOCH_MS);
    expect(registry.nextId(state, "x")).toBe("x_1_000001");
    expect(Number.isFinite(registry.clock.now())).toBe(true);
  });
  test("createSessionState sanitises direct callers too", () => {
    const state = createSessionState("s2", Infinity, -Infinity);
    expect(state.seed).toBe(1);
    expect(state.startMs).toBe(DEFAULT_MOCK_EPOCH_MS);
  });
  test("ordinary seed and start are unchanged", () => {
    const state = createSessionState("s3", 42.9, DEFAULT_MOCK_EPOCH_MS + 1000);
    expect(state.seed).toBe(42);
    expect(state.startMs).toBe(DEFAULT_MOCK_EPOCH_MS + 1000);
  });
});
