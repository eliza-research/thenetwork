import { describe, expect, test } from "vitest";
import { stripMetadata } from "../src/photos.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const cat = (...xs: Uint8Array[]) => {
  const o = new Uint8Array(xs.reduce((n, x) => n + x.length, 0));
  let i = 0;
  for (const x of xs) { o.set(x, i); i += x.length; }
  return o;
};
const rchunk = (type: string, data: Uint8Array) =>
  cat(enc(type), Uint8Array.from([data.length & 0xff, (data.length >> 8) & 0xff, 0, 0]), data,
    data.length & 1 ? Uint8Array.from([0]) : new Uint8Array(0));
const riff = (body: Uint8Array) =>
  cat(enc("RIFF"), Uint8Array.from([body.length & 0xff, (body.length >> 8) & 0xff, 0, 0]), body);
const still = () => riff(cat(enc("WEBP"), rchunk("VP8 ", enc("FRAMEDATA"))));

describe("stripMetadata WebP RIFF trailer", () => {
  test("a second image chunk appended past the RIFF size is dropped", () => {
    const out = stripMetadata(cat(still(), rchunk("VP8 ", enc("TRAILERSCAN"))), "image/webp");
    expect(Buffer.from(out).includes(Buffer.from("FRAMEDATA"))).toBe(true);
    expect(Buffer.from(out).includes(Buffer.from("TRAILERSCAN"))).toBe(false);
    expect(out.length).toBe(still().length);
  });
  test("garbage past the RIFF size is ignored, like a JPEG post-EOI tail", () => {
    const out = stripMetadata(cat(still(), enc("GARBAGE!")), "image/webp");
    expect(Buffer.from(out).includes(Buffer.from("FRAMEDATA"))).toBe(true);
    expect(out.length).toBe(still().length);
  });
});
