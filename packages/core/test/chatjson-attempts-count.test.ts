import { describe, expect, it } from "vitest";
import { tryChatJson } from "../src/chatJson.ts";

describe("tryChatJson exhausted attempts count", () => {
  it("reports the whole attempts actually made for a fractional budget", async () => {
    let calls = 0;
    const llm = { chat: async () => { calls++; throw new Error("no"); } };
    const r = await tryChatJson(llm as never, [{ role: "user", content: "x" }], raw => raw, { attempts: 2.5 });
    expect(r.ok).toBe(false);
    expect(calls).toBe(3);
    if (!r.ok) expect(r.attempts).toBe(3);
  });
  it("reports zero attempts for a NaN budget", async () => {
    let calls = 0;
    const llm = { chat: async () => { calls++; return "{}"; } };
    const r = await tryChatJson(llm as never, [{ role: "user", content: "x" }], raw => raw, { attempts: Number.NaN });
    expect(r.ok).toBe(false);
    expect(calls).toBe(0);
    if (!r.ok) expect(r.attempts).toBe(0);
  });
});
