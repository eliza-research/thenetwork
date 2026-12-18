import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("assertSendableUrl trailing-dot hosts", () => {
  test("a trailing dot still names an allowed host", () => {
    expect(assertSendableUrl("https://ntwrk.party./t/T-234567")).toBe("https://ntwrk.party./t/T-234567");
    expect(assertSendableUrl("https://chatgpt.com./?prompt=x")).toBe("https://chatgpt.com./?prompt=x");
    expect(assertSendableUrl("https://app.example.com./t/x", ["App.Example.com."])).toBe("https://app.example.com./t/x");
    expect(assertSendableUrl("https://app.example.com/t/x", [" app.example.com "])).toBe("https://app.example.com/t/x");
  });
  test("a trailing dot does not disguise a shortener or a stranger", () => {
    expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly"])).toThrow(/shortener/i);
    expect(() => assertSendableUrl("https://evil.example./t/x")).toThrow(/not allowed/i);
    expect(() => assertSendableUrl("https://ntwrk.party.evil.example/t/x")).toThrow(/not allowed/i);
  });
});
