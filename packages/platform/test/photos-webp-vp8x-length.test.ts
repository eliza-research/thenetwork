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
const chunk = (type: string, payload: Uint8Array) =>
  cat(enc(type), Uint8Array.from([payload.length, 0, 0, 0]), payload,
    payload.length % 2 ? Uint8Array.from([0]) : new Uint8Array(0));
const webp = (vp8x: Uint8Array) => riff(cat(chunk("VP8X", vp8x), chunk("VP8 ", enc("FRAMEDATA"))));

describe("stripMetadata WebP VP8X length", () => {
  test("a VP8X chunk that is not the defined 10 bytes is refused", () => {
    // VP8X carries the feature flags and the canvas size in exactly 10 bytes;
    // a short or long one is not a decodable extended header.
    for (const vp8x of [new Uint8Array(0), Uint8Array.of(0x2c), new Uint8Array(9), new Uint8Array(11)]) {
      expect(() => stripMetadata(webp(vp8x), "image/webp")).toThrow(BadImage);
    }
  });
  test("a 10-byte VP8X strips cleanly and its ICC/EXIF/XMP flags are cleared", () => {
    const out = stripMetadata(webp(Uint8Array.from([0x2c, 0, 0, 0, 0, 0, 0, 0, 0, 0])), "image/webp");
    expect(Buffer.from(out).includes(Buffer.from("FRAMEDATA"))).toBe(true);
    expect(out[20]! & 0x2c).toBe(0);
  });
});
