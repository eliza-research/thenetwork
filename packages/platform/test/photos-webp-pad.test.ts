import { describe, expect, test } from "vitest";
import { BadImage, stripMetadata } from "../src/photos.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const cat = (...xs: Uint8Array[]) => {
  const o = new Uint8Array(xs.reduce((n, x) => n + x.length, 0));
  let i = 0;
  for (const x of xs) { o.set(x, i); i += x.length; }
  return o;
};
const riff = (body: Uint8Array) => cat(enc("RIFF"), Uint8Array.from([body.length + 4, 0, 0, 0]), enc("WEBP"), body);
const chunk = (type: string, payload: Uint8Array, pad = true) =>
  cat(enc(type), Uint8Array.from([payload.length, 0, 0, 0]), payload,
    pad && payload.length % 2 ? Uint8Array.from([0]) : new Uint8Array(0));

describe("stripMetadata WebP pad byte", () => {
  test("an odd-length image chunk without its pad byte is refused", () => {
    const w = riff(chunk("VP8 ", enc("ABC"), false));
    expect(() => stripMetadata(w, "image/webp")).toThrow(BadImage);
  });
  test("the same chunk with its pad byte strips cleanly", () => {
    const w = riff(chunk("VP8 ", enc("ABC"), true));
    const out = stripMetadata(w, "image/webp");
    expect(Buffer.from(out).includes(Buffer.from("ABC"))).toBe(true);
    expect(out.length % 2).toBe(0);
  });
});
