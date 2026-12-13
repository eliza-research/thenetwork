import { describe, expect, it } from "vitest";
import { withRetry } from "../src/photos.ts";
describe("withRetry options", () => {
  it("NaN attempts stops after the default three tries", async () => {
    let calls = 0;
    const inner = { id: "r", rate: async () => { calls++; throw Object.assign(new Error("busy"), { status: 503 }); } };
    const wrapped = withRetry(inner as never, { attempts: Number.NaN, baseMs: Number.NaN, sleep: async () => {} });
    await expect(wrapped.rate({} as never, [])).rejects.toThrow("busy");
    expect(calls).toBe(3);
  });
});
