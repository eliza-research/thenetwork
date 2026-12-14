import { describe, expect, test } from "vitest";
import { turnstileSiteKey } from "../src/api/turnstile.ts";

describe("ui-turnstile-sitekey-whitespace", () => {
  test("ui-turnstile-sitekey-whitespace", () => {
    const docWith = (content: string) => ({ querySelector: () => ({ content }) }) as never;
    expect(turnstileSiteKey(docWith(" abc def "))).toBe("");
    expect(turnstileSiteKey(docWith(" {{sitekey}} "))).toBe("");
    expect(turnstileSiteKey(docWith(" 0x4AAAAAAA "))).toBe("0x4AAAAAAA");
  });
});
