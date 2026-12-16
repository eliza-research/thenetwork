import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-designboards", () => {
  test("notify-sendable-shorteners-designboards", () => {
    expect(() => assertSendableUrl("https://figma.com/abc", ["figma.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://canva.com/abc", ["canva.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://miro.com/abc", ["miro.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://mural.co/abc", ["mural.co"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://whimsical.com/abc", ["whimsical.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://excalidraw.com/abc", ["excalidraw.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://tldraw.com/abc", ["tldraw.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://framer.com/abc", ["framer.com"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
