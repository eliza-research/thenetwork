import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("assertSendableUrl trailing-dot host", () => {
  test("a trailing dot names the same allowed host", () => {
    expect(assertSendableUrl("https://ntwrk.party./t/T-234567")).toBe("https://ntwrk.party./t/T-234567");
    expect(assertSendableUrl("https://chatgpt.com./?prompt=x")).toBe("https://chatgpt.com./?prompt=x");
  });

  test("extraHosts match with or without the trailing dot", () => {
    expect(assertSendableUrl("https://app.example.com./t/T-234567", ["app.example.com"])).toBe(
      "https://app.example.com./t/T-234567",
    );
    expect(assertSendableUrl("https://app.example.com/t/T-234567", ["App.Example.com."])).toBe(
      "https://app.example.com/t/T-234567",
    );
  });

  test("a trailing dot does not hide a public shortener or a lookalike host", () => {
    expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/shortener/i);
    expect(() => assertSendableUrl("https://ntwrk.party.evil.com./t/T-234567")).toThrow(/host not allowed/i);
    expect(() => assertSendableUrl("https://evilntwrk.party./t/T-234567")).toThrow(/host not allowed/i);
  });
});
