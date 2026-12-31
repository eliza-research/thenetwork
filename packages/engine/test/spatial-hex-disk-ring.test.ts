import { describe, expect, test } from "vitest";
import { hexGridDisk, latLonToHex, MAX_HEX_DISK_RING } from "../src/spatialIndex.ts";

describe("hexGridDisk ring bound", () => {
  test("an enormous ring is capped instead of materializing billions of cell keys", () => {
    const center = latLonToHex(40.7128, -74.006, 6);
    expect(hexGridDisk(center, 1_000_000)).toHaveLength(1 + 3 * MAX_HEX_DISK_RING * (MAX_HEX_DISK_RING + 1));
    expect(hexGridDisk(center, 1_000_000)).toEqual(hexGridDisk(center, MAX_HEX_DISK_RING));
  });

  test("ordinary rings are unchanged", () => {
    const center = latLonToHex(40.7128, -74.006, 6);
    expect(hexGridDisk(center, 0)).toEqual([center.key]);
    expect(hexGridDisk(center, 2)).toHaveLength(19);
    expect(hexGridDisk(center, NaN)).toEqual([center.key]);
  });
});
