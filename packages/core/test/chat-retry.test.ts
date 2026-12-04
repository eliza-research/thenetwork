// spec/chatRetry.md, "Story: Finish a structured request within its budget"
import { describe, expect, test } from "vitest";
import { tryChatJson } from "../src/chatJson.ts";
import {
  deadlineExpired,
  hasDeadline,
  initial,
  isFinalCode,
  step,
} from "../src/generated/chatRetry.ts";
import { LLMError, type ChatMessage, type LLM } from "../src/llm.ts";

const baseMessages: ChatMessage[] = [{ role: "user", content: "return json" }];
const parseOk = (raw: unknown): { ok: true } => {
  const obj = raw as { ok?: unknown };
  if (obj?.ok !== true) throw new Error("expected ok=true");
  return { ok: true };
};

describe("chatRetry structured request budget and lifecycle", () => {
  test("a zero attempt limit exhausts without calling the client and retains configured limit", async () => {
    let calls = 0;
    const llm: LLM = {
      async chat() {
        calls += 1;
        return "{\"ok\": true}";
      },
    };
    const res = await tryChatJson(llm, baseMessages, parseOk, { attempts: 0 });
    expect(res).toEqual({ ok: false, error: undefined, attempts: 0, stopped: false });
    expect(calls).toBe(0);

    const fractionalRes = await tryChatJson(
      { async chat() { calls += 1; return "not-json"; } },
      baseMessages,
      parseOk,
      { attempts: 1.5 },
    );
    expect(fractionalRes.ok).toBe(false);
    if (!fractionalRes.ok) {
      expect(fractionalRes.stopped).toBe(false);
      expect(fractionalRes.attempts).toBe(1.5);
    }
    expect(calls).toBe(2);
  });

  test("unbounded (Infinity) retries until validation succeeds and respects budget growth", async () => {
    const tokenBudgets: Array<number | undefined> = [];
    const afterEvents: Array<[number, boolean]> = [];
    const llm: LLM = {
      async chat(_msgs, opts) {
        tokenBudgets.push(opts?.maxTokens);
        if (tokenBudgets.length < 4) return "{\"ok\": false}";
        return "{\"ok\": true}";
      },
    };
    const res = await tryChatJson(llm, baseMessages, parseOk, {
      attempts: Infinity,
      maxTokens: 100,
      grow: n => n * 2,
      afterAttempt: (attempt, ok) => { afterEvents.push([attempt, ok]); },
    });
    expect(res).toEqual({ ok: true, value: { ok: true }, attempts: 4 });
    expect(tokenBudgets).toEqual([100, 200, 400, 800]);
    expect(afterEvents).toEqual([[0, false], [1, false], [2, false], [3, true]]);
  });

  test("only a positive timeout sets a deadline; cancellation wins over deadline and beforeAttempt throw stops cleanly", async () => {
    expect(hasDeadline(false, 5000)).toBe(false);
    expect(hasDeadline(true, 0)).toBe(false);
    expect(hasDeadline(true, -10)).toBe(false);
    expect(hasDeadline(true, 1)).toBe(true);
    expect(deadlineExpired(false, 0)).toBe(false);
    expect(deadlineExpired(true, 0)).toBe(true);
    expect(deadlineExpired(true, 1)).toBe(false);

    // Zero timeout omits deadlineMs on client call
    let seenDeadline: number | undefined = -1;
    const okRes = await tryChatJson(
      {
        async chat(_m, opts) {
          seenDeadline = opts?.deadlineMs;
          return "{\"ok\": true}";
        },
      },
      baseMessages,
      parseOk,
      { attempts: 1, deadlineMs: 0 },
    );
    expect(okRes).toEqual({ ok: true, value: { ok: true }, attempts: 1 });
    expect(seenDeadline).toBeUndefined();

    // beforeAttempt throwing stops before starting an attempt
    let clientCalled = false;
    const stopErr = new Error("spend cap reached");
    const hookRes = await tryChatJson(
      { async chat() { clientCalled = true; return "{\"ok\": true}"; } },
      baseMessages,
      parseOk,
      { attempts: 3, beforeAttempt: () => { throw stopErr; } },
    );
    expect(hookRes).toEqual({ ok: false, error: stopErr, attempts: 0, stopped: true });
    expect(clientCalled).toBe(false);

    // Cancelled signal wins over expired deadline and does not read clock on preflight
    let clockReads = 0;
    const controller = new AbortController();
    controller.abort();
    const cancelRes = await tryChatJson(
      { async chat() { clientCalled = true; return "{\"ok\": true}"; } },
      baseMessages,
      parseOk,
      {
        attempts: 2,
        deadlineMs: 100,
        signal: controller.signal,
        clock: { now: () => { clockReads += 1; return 10_000; } },
      },
    );
    expect(cancelRes.ok).toBe(false);
    if (!cancelRes.ok) {
      expect(cancelRes.stopped).toBe(true);
      expect(cancelRes.attempts).toBe(0);
      expect(cancelRes.error).toBeInstanceOf(LLMError);
      expect((cancelRes.error as LLMError).code).toBe("aborted");
    }
    expect(clockReads).toBe(0);
  });

  test("terminal LLM errors stop the retry loop immediately while non-terminal errors retry until exhaustion", async () => {
    for (const code of ["aborted", "deadline", "budget"] as const) {
      expect(isFinalCode(code)).toBe(true);
      let calls = 0;
      let grew = 0;
      const res = await tryChatJson(
        {
          async chat() {
            calls += 1;
            throw new LLMError(code, `fatal ${code}`);
          },
        },
        baseMessages,
        parseOk,
        { attempts: 4, maxTokens: 100, grow: n => { grew += 1; return n + 50; } },
      );
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.stopped).toBe(true);
        expect(res.attempts).toBe(1);
        expect((res.error as LLMError).code).toBe(code);
      }
      expect(calls).toBe(1);
      expect(grew).toBe(0);
    }

    expect(isFinalCode("timeout")).toBe(false);
    let nonTermCalls = 0;
    let growCalls = 0;
    const exhausted = await tryChatJson(
      {
        async chat() {
          nonTermCalls += 1;
          throw new LLMError("timeout", "transient");
        },
      },
      baseMessages,
      parseOk,
      { attempts: 3, maxTokens: 100, grow: n => { growCalls += 1; return n + 50; } },
    );
    expect(exhausted.ok).toBe(false);
    if (!exhausted.ok) {
      expect(exhausted.stopped).toBe(false);
      expect(exhausted.attempts).toBe(3);
    }
    expect(nonTermCalls).toBe(3);
    expect(growCalls).toBe(3);
  });

  test("state machine terminal phases stay closed and only preflight starts an attempt", () => {
    const ready = step(initial, { type: "configure", attemptLimit: 2, unbounded: false });
    expect(ready.phase).toBe("Ready");
    const req = step(ready, { type: "preflight", cancelled: false, expired: false });
    expect(req).toMatchObject({ phase: "Requesting", attemptsStarted: 1 });
    const accepted = step(req, { type: "acceptReply" });
    expect(accepted.phase).toBe("Accepted");
    expect(step(accepted, { type: "preflight", cancelled: false, expired: false })).toEqual(accepted);
    expect(step(accepted, { type: "rejectReply", terminal: true })).toEqual(accepted);
  });
});
