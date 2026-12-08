// spec/chatRetry.md, "Story: Finish a structured request within its budget"
import { describe, expect, test } from "vitest";
import { tryChatJson } from "../src/chatJson.ts";
import type { ChatMessage, LLM } from "../src/llm.ts";

const baseMessages: ChatMessage[] = [{ role: "user", content: "return json" }];
const parseOk = (raw: unknown): { ok: true } => {
  const obj = raw as { ok?: unknown };
  if (obj?.ok !== true) throw new Error("expected ok=true");
  return { ok: true };
};

describe("chatJson retry snippet truncation", () => {
  test("does not split a surrogate pair at the snippet limit", async () => {
    const seen: ChatMessage[][] = [];
    const replies = ["x".repeat(599) + "\u{1F600}y", '{"ok":true}'];
    const llm: LLM = {
      async chat(messages) {
        seen.push(messages);
        return replies[seen.length - 1];
      },
    };
    const res = await tryChatJson(llm, baseMessages, parseOk, { attempts: 2 });
    expect(res.ok).toBe(true);
    expect(seen).toHaveLength(2);
    expect(seen[1][1].content).toBe("x".repeat(599));
    const last = seen[1][1].content.charCodeAt(seen[1][1].content.length - 1);
    expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
  });
});
