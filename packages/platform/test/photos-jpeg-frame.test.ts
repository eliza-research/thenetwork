import { describe, expect, test } from "vitest";
import { BadImage, sniffType, stripMetadata } from "../src/photos.ts";

const seg = (marker: number, payload: Uint8Array) =>
  Uint8Array.from([0xff, marker, (payload.length + 2) >> 8, (payload.length + 2) & 0xff, ...payload]);
const cat = (...xs: Uint8Array[]) => Uint8Array.from(xs.flatMap(x => [...x]));
const enc = (s: string) => new TextEncoder().encode(s);
const soi = Uint8Array.of(0xff, 0xd8);
const eoi = Uint8Array.of(0xff, 0xd9);
const scan = cat(seg(0xda, new Uint8Array(10)), enc("SCANDATA"));

describe("JPEG frame header", () => {
  test("a scan with no frame header before it is refused", () => {
    const noFrame = cat(soi, scan, eoi);
    const lateFrame = cat(soi, scan, seg(0xc0, new Uint8Array(15)), eoi);
    const tablesOnly = cat(soi, seg(0xdb, new Uint8Array(65)), seg(0xc4, new Uint8Array(20)), scan, eoi);
    for (const b of [noFrame, lateFrame, tablesOnly]) {
      expect(sniffType(b)).toBe("image/jpeg");
      expect(() => stripMetadata(b, "image/jpeg")).toThrow(BadImage);
    }
  });

  test("a frame header before the scan is kept, baseline and progressive", () => {
    for (const sof of [0xc0, 0xc2]) {
      const out = stripMetadata(cat(soi, seg(sof, new Uint8Array(15)), scan, eoi), "image/jpeg");
      expect(Buffer.from(out).includes(Buffer.from("SCANDATA"))).toBe(true);
      expect(Array.from(out.subarray(-2))).toEqual([0xff, 0xd9]);
    }
  });
});
