import { describe, expect, test } from "vitest";
import { tryChatJson } from "../src/chatJson.ts";

function failingLlm() {
  let calls = 0;
  const llm = {
    chat: async () => {
      calls++;
      return "not json";
    },
  } as never;
  return { llm, calls: () => calls };
}

describe("tryChatJson exhausted result", () => {
  test("attempts reports the requests actually made", async () => {
    const { llm, calls } = failingLlm();
    const result = await tryChatJson(llm, [], (x) => x, { attempts: 2.5 });
    expect(result.ok).toBe(false);
    expect(calls()).toBe(3);
    if (!result.ok) expect(result.attempts).toBe(3);
  });

  test("a non-positive budget makes no requests and reports none", async () => {
    const { llm, calls } = failingLlm();
    const result = await tryChatJson(llm, [], (x) => x, { attempts: -1 });
    expect(result.ok).toBe(false);
    expect(calls()).toBe(0);
    if (!result.ok) expect(result.attempts).toBe(0);
  });

  test("an integer budget is unchanged", async () => {
    const { llm, calls } = failingLlm();
    const result = await tryChatJson(llm, [], (x) => x, { attempts: 2 });
    expect(result.ok).toBe(false);
    expect(calls()).toBe(2);
    if (!result.ok) expect(result.attempts).toBe(2);
  });
});
