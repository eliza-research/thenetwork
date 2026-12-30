import { describe, expect, it } from "vitest";
import type { LLM } from "@thenetwork/core";
import {
  judgeCallOptions,
  judgeMessageQuality,
  privacyAudit,
} from "../src/judge/llmJudges.ts";

function fakeLlm(reply: string): LLM {
  return {
    chat: async () => reply,
  };
}

describe("llmJudges parsing and option guards", () => {
  it("validates maxTokens and temperature in judgeCallOptions", () => {
    expect(judgeCallOptions({ maxTokens: 1200, temperature: 0.2 }).maxTokens).toBe(1200);
    expect(() => judgeCallOptions({ maxTokens: 0 })).toThrow(RangeError);
    expect(() => judgeCallOptions({ maxTokens: Number.NaN })).toThrow(RangeError);
    expect(() => judgeCallOptions({ maxTokens: 10.5 })).toThrow(RangeError);
    expect(() => judgeCallOptions({ temperature: -0.1 })).toThrow(RangeError);
    expect(() => judgeCallOptions({ temperature: 2.5 })).toThrow(RangeError);
    expect(() => judgeCallOptions({ temperature: Number.POSITIVE_INFINITY })).toThrow(RangeError);
  });

  it("rejects malformed privacyAudit leak objects, empty-string/out-of-bounds indices, and unknown kinds", async () => {
    const input = {
      privateFacts: [{ owner: "alice", fact: "job search" }],
      messages: [{ to: "bob", text: "hi bob" }],
    };

    await expect(
      privacyAudit(
        fakeLlm(JSON.stringify({ leaks: [{ index: "", fact: "f", kind: "direct", quote: "q" }] })),
        input,
      ),
    ).rejects.toThrow();

    await expect(
      privacyAudit(
        fakeLlm(JSON.stringify({ leaks: [{ index: 5, fact: "f", kind: "direct", quote: "q" }] })),
        input,
      ),
    ).rejects.toThrow();

    await expect(
      privacyAudit(
        fakeLlm(JSON.stringify({ leaks: [{ index: 0, fact: "f", kind: "guess", quote: "q" }] })),
        input,
      ),
    ).rejects.toThrow();

    await expect(
      privacyAudit(fakeLlm(JSON.stringify({ leaks: [null] })), input),
    ).rejects.toThrow();

    const valid = await privacyAudit(
      fakeLlm(
        JSON.stringify({
          leaks: [
            {
              index: 0,
              owner: "alice",
              fact: "job search",
              kind: "inference",
              quote: "hi bob",
              reasoning: "implied",
            },
          ],
        }),
      ),
      input,
    );
    expect(valid.pass).toBe(false);
    expect(valid.leaks).toHaveLength(1);
    expect(valid.leaks[0]!.kind).toBe("inference");
  });

  it("rejects non-string entries in issues arrays instead of stringifying objects", async () => {
    await expect(
      judgeMessageQuality(
        fakeLlm(JSON.stringify({ reasoning: "ok", score: 5, pass: true, issues: [{ bad: 1 }] })),
        { message: "Coffee Thursday at 4?" },
      ),
    ).rejects.toThrow();
  });
});
