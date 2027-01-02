import { describe, expect, test } from "vitest";
import { stripMetadata } from "../src/photos.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const cat = (...xs: Uint8Array[]) => {
  const o = new Uint8Array(xs.reduce((n, x) => n + x.length, 0));
  let i = 0;
  for (const x of xs) { o.set(x, i); i += x.length; }
  return o;
};
const has = (b: Uint8Array, s: string) => Buffer.from(b).includes(Buffer.from(s));

/** A big-endian TIFF whose only IFD entry is Orientation=6, with GPS text after the IFD. */
const tiffOrientation6 = () => cat(
  enc("MM"), Uint8Array.of(0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0),
  enc("GPSLatitude 40.7128"),
);

const pngChunk = (type: string, data: Uint8Array) =>
  cat(Uint8Array.of(0, 0, (data.length >> 8) & 0xff, data.length & 0xff), enc(type), data, new Uint8Array(4));
const png = () => cat(
  Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
  pngChunk("IHDR", new Uint8Array(13)),
  pngChunk("eXIf", tiffOrientation6()),
  pngChunk("IDAT", enc("PIXELS")),
  pngChunk("IEND", new Uint8Array(0)),
);

const riffChunk = (type: string, data: Uint8Array) =>
  cat(enc(type), Uint8Array.of(data.length & 0xff, (data.length >> 8) & 0xff, 0, 0), data,
    data.length & 1 ? Uint8Array.of(0) : new Uint8Array(0));
const webp = () => {
  const body = cat(
    enc("WEBP"),
    riffChunk("VP8X", Uint8Array.from([0x2c, 0, 0, 0, 0, 0, 0, 0, 0, 0])),
    riffChunk("ICCP", enc("ICCPROFILE")),
    riffChunk("VP8 ", enc("FRAMEDATA")),
    riffChunk("EXIF", tiffOrientation6()),
    riffChunk("XMP ", enc("<x:xmpmeta/>")),
  );
  return cat(enc("RIFF"), Uint8Array.of((body.length + 4) & 0xff, ((body.length + 4) >> 8) & 0xff, 0, 0), body);
};

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

describe("stripMetadata keeps photo orientation for PNG and WebP, like JPEG", () => {
  test("a PNG eXIf and a WebP EXIF orientation survive as a minimal TIFF; the GPS text does not", () => {
    const p = stripMetadata(png(), "image/png");
    expect(has(p, "GPS")).toBe(false);
    expect(has(p, "PIXELS")).toBe(true);
    const at = Buffer.from(p).indexOf(Buffer.from("eXIf"));
    expect(at).toBeGreaterThan(0);
    const len = (p[at - 4]! << 24) | (p[at - 3]! << 16) | (p[at - 2]! << 8) | p[at - 1]!;
    const data = p.subarray(at + 4, at + 4 + len);
    // The synthesized TIFF names Orientation (0x0112) = 6 and nothing else.
    expect(Buffer.from(data).includes(Buffer.from([0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6]))).toBe(true);
    const storedCrc = ((p[at + 4 + len]! << 24) | (p[at + 5 + len]! << 16) | (p[at + 6 + len]! << 8) | p[at + 7 + len]!) >>> 0;
    expect(storedCrc).toBe(crc32(p.subarray(at, at + 4 + len)));

    const w = stripMetadata(webp(), "image/webp");
    expect(has(w, "GPS")).toBe(false);
    expect(has(w, "ICCPROFILE")).toBe(false);
    expect(has(w, "xmpmeta")).toBe(false);
    expect(has(w, "FRAMEDATA")).toBe(true);
    expect(has(w, "EXIF")).toBe(true);
    expect(Buffer.from(w).includes(Buffer.from([0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6]))).toBe(true);
    // VP8X flags: EXIF (0x08) stays because the minimal EXIF chunk stays; ICC (0x20) and XMP (0x04) clear.
    expect(w[20]! & 0x08).toBe(0x08);
    expect(w[20]! & 0x24).toBe(0);

    // The orientation-free form (the banned-media plain hash) drops it for both types.
    expect(has(stripMetadata(png(), "image/png", false), "eXIf")).toBe(false);
    expect(has(stripMetadata(webp(), "image/webp", false), "EXIF")).toBe(false);
  });

  test("a Buffer WebP input is not mutated when the VP8X flags are rewritten", () => {
    const input = Buffer.from(webp());
    const before = Buffer.from(input);
    const w = stripMetadata(input, "image/webp");
    expect(w[20]! & 0x08).toBe(0x08);
    expect(w[20]! & 0x24).toBe(0);
    expect(Buffer.compare(input, before)).toBe(0);
  });

  test("a simple-format WebP with a stray EXIF chunk and no VP8X drops the EXIF instead of emitting it undeclared", () => {
    const body = cat(
      enc("WEBP"),
      riffChunk("VP8 ", enc("FRAMEDATA")),
      riffChunk("EXIF", tiffOrientation6()),
    );
    const simple = cat(enc("RIFF"), Uint8Array.of((body.length + 4) & 0xff, ((body.length + 4) >> 8) & 0xff, 0, 0), body);
    const w = stripMetadata(simple, "image/webp");
    expect(has(w, "FRAMEDATA")).toBe(true);
    expect(has(w, "EXIF")).toBe(false);
    expect(has(w, "GPS")).toBe(false);
    expect(Buffer.from(w).includes(Buffer.from([0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6]))).toBe(false);
  });
});
