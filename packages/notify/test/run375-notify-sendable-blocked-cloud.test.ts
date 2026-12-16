import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-cloud", () => {
  test("notify-sendable-blocked-cloud", () => {
    expect(() => assertSendableUrl("https://digitalocean.com/abc", ["digitalocean.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://linode.com/abc", ["linode.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://vultr.com/abc", ["vultr.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://heroku.com/abc", ["heroku.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://netlify.com/abc", ["netlify.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://vercel.com/abc", ["vercel.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://fly.io/abc", ["fly.io"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://supabase.com/abc", ["supabase.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.digitalocean.com/abc", ["app.digitalocean.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://digitalocean.com./abc", ["digitalocean.com."])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/); expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q"); expect(assertSendableUrl("https://evildigitalocean.com/abc", ["evildigitalocean.com"])).toBe("https://evildigitalocean.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
