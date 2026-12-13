import { describe, expect, it } from "vitest";
import { photoSetSha } from "../src/photo-relay.ts";
describe("photoSetSha set semantics", () => {
  it("ignores row order and duplicates, still distinguishes sets", () => {
    const a = { id: "a", sha256: "1" }, b = { id: "b", sha256: "2" };
    expect(photoSetSha([b, a, b])).toBe(photoSetSha([a, b]));
    expect(photoSetSha([a])).not.toBe(photoSetSha([a, b]));
  });
});
