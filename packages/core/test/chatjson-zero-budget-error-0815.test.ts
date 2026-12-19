import { describe, expect, test } from "vitest";
import { tryChatJson } from "../src/chatJson.ts";

const llm = { chat: async () => "not json" } as never;

describe("tryChatJson with a budget that allows no requests", () => {
  test("attempts 0, negative or NaN exhaust with a real error, never undefined", async () => {
    for (const attempts of [0, -1, Number.NaN]) {
      const result = await tryChatJson(llm, [], (x) => x, { attempts });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toBeInstanceOf(Error);
        expect(result.stopped).toBe(false);
      }
    }
  });

  test("a normal exhausted budget keeps the last failure as its error", async () => {
    const result = await tryChatJson(llm, [], (x) => x, { attempts: 1 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBeInstanceOf(Error);
  });
});
