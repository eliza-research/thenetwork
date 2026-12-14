import { describe, expect, test } from "vitest";
import { hexGridDisk } from "../src/spatialIndex.ts";

describe("eng-hexdisk-huge-ring-cap", () => {
  test("eng-hexdisk-huge-ring-cap", () => {
    const center = { res: 6, q: 0, r: 0 } as never; expect(hexGridDisk(center, 1000).length).toBe(hexGridDisk(center, 32).length);
    expect(hexGridDisk(center, 1).length).toBe(7); expect(hexGridDisk(center, 0).length).toBe(1);
  });
});
