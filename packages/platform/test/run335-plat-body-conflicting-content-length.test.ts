import { describe, expect, test } from "vitest";
import { readCapped } from "../src/body.ts";

describe("plat-body-conflicting-content-length", () => {
  test("plat-body-conflicting-content-length", async () => {
    const req = (len: string) => ({ headers: new Headers({ "content-length": len }), body: null }) as never;
    expect(await readCapped(req("5, 6"), 10)).toBe("too_large");
    expect((await readCapped(req("5, 5"), 10) as Uint8Array).length).toBe(0);
  });
});
