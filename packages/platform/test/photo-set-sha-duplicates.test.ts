import { describe, expect, test } from "vitest";
import { photoSetSha } from "../src/photo-relay.ts";
describe("photoSetSha duplicate rows", () => {
  test("the same row twice hashes like once", () => {
    const row = { id: "ph1", sha256: "abc" };
    expect(photoSetSha([row, row])).toBe(photoSetSha([row]));
    expect(photoSetSha([row, { id: "ph1", sha256: "def" }])).not.toBe(photoSetSha([row]));
    expect(photoSetSha([row, { id: "ph2", sha256: "abc" }])).not.toBe(photoSetSha([row]));
  });
});
