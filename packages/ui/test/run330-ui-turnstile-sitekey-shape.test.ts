import { describe, expect, test } from "vitest";
import { turnstileSiteKey } from "../src/api/turnstile.ts";

describe("ui-turnstile-sitekey-shape", () => {
  test("ui-turnstile-sitekey-shape", () => {
    const doc = (content: string) => ({ querySelector: () => ({ content }) }) as never; expect(turnstileSiteKey(doc("0x4AAAAAAA key"))).toBe(""); expect(turnstileSiteKey(doc("{{TURNSTILE_SITEKEY}}"))).toBe(""); expect(turnstileSiteKey(doc("key\u202Eevil"))).toBe("");
    expect(turnstileSiteKey(doc(" 0x4AAAAAAABkMYinukE8nzYB "))).toBe("0x4AAAAAAABkMYinukE8nzYB"); expect(turnstileSiteKey(doc(""))).toBe("");
  });
});
