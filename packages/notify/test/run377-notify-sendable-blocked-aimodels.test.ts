import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-aimodels", () => {
  test("notify-sendable-blocked-aimodels", () => {
    expect(() => assertSendableUrl("https://perplexity.ai/abc", ["perplexity.ai"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://midjourney.com/abc", ["midjourney.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://runwayml.com/abc", ["runwayml.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://huggingface.co/abc", ["huggingface.co"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://replicate.com/abc", ["replicate.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://groq.com/abc", ["groq.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://together.ai/abc", ["together.ai"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://fireworks.ai/abc", ["fireworks.ai"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.perplexity.ai/abc", ["app.perplexity.ai"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://perplexity.ai./abc", ["perplexity.ai."])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/); expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q"); expect(assertSendableUrl("https://evilperplexity.ai/abc", ["evilperplexity.ai"])).toBe("https://evilperplexity.ai/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
    expect(() => assertSendableUrl("https://perplexity.ai../abc", ["perplexity.ai.."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://app.perplexity.ai../abc", ["app.perplexity.ai.."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://bit.ly../abc", ["bit.ly.."])).toThrow(/public shortener/);
  });
});
