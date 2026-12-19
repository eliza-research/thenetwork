import { describe, expect, test } from "vitest";
import { tryChatJson } from "../src/chatJson.ts";

describe("tryChatJson cancellation", () => {
  test("an already-aborted signal runs neither beforeAttempt nor the client", async () => {
    let hooks = 0;
    let calls = 0;
    const llm = { chat: async () => { calls++; return "{}"; } } as never;
    const controller = new AbortController();
    controller.abort();
    const result = await tryChatJson(llm, [], (x) => x, {
      signal: controller.signal,
      beforeAttempt: () => { hooks++; throw new Error("spend guard"); },
    });
    expect(hooks).toBe(0);
    expect(calls).toBe(0);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.attempts).toBe(0);
      expect(result.stopped).toBe(true);
      expect(result.error).toBeInstanceOf(Error);
      expect((result.error as Error).message).toContain("aborted");
    }
  });

  test("a live signal still runs beforeAttempt before the request", async () => {
    let hooks = 0;
    const llm = { chat: async () => "{}" } as never;
    const result = await tryChatJson(llm, [], (x) => x, {
      signal: new AbortController().signal,
      beforeAttempt: () => { hooks++; },
    });
    expect(hooks).toBe(1);
    expect(result).toEqual({ ok: true, value: {}, attempts: 1 });
  });
});
