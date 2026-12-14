import { describe, expect, test } from "vitest";
import { photoSetSha } from "../src/photo-relay.ts";

describe("plat-photo-set-sha-order", () => {
  test("plat-photo-set-sha-order", () => {
    const rows = [{ id: "b", sha256: "2" }, { id: "a", sha256: "1" }]; expect(photoSetSha(rows as never)).toBe(photoSetSha([...rows].reverse() as never));
    expect(photoSetSha([{ id: "a", sha256: "1" }] as never)).not.toBe(photoSetSha([{ id: "a", sha256: "9" }] as never));
  });
});
