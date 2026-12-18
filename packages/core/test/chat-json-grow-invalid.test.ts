import { describe, expect, test } from "vitest";
import { tryChatJson } from "../src/chatJson.ts";
import type { ChatMessage, LLM } from "../src/llm.ts";

const messages: ChatMessage[] = [{ role: "user", content: "return json" }];
const parseOk = (raw: unknown): { ok: true } => {
  const obj = raw as { ok?: unknown };
  if (obj?.ok !== true) throw new Error("expected ok=true");
  return { ok: true };
};

describe("chatJson grow budget", () => {
  test.each([NaN, 0, -50, Infinity])("a grow returning %s keeps the current budget for the next attempt", async (grown) => {
    const budgets: Array<number | undefined> = [];
    const llm: LLM = {
      async chat(_msgs, opts) {
        budgets.push(opts?.maxTokens);
        return budgets.length < 3 ? '{"ok": false}' : '{"ok": true}';
      },
    };
    const res = await tryChatJson(llm, messages, parseOk, { attempts: 3, maxTokens: 100, grow: () => grown });
    expect(res).toEqual({ ok: true, value: { ok: true }, attempts: 3 });
    expect(budgets).toEqual([100, 100, 100]);
  });

  test("a positive finite grow still raises the next attempt's budget", async () => {
    const budgets: Array<number | undefined> = [];
    const llm: LLM = {
      async chat(_msgs, opts) {
        budgets.push(opts?.maxTokens);
        return budgets.length < 2 ? '{"ok": false}' : '{"ok": true}';
      },
    };
    const res = await tryChatJson(llm, messages, parseOk, { attempts: 2, maxTokens: 100, grow: n => n * 2 });
    expect(res.ok).toBe(true);
    expect(budgets).toEqual([100, 200]);
  });
});
