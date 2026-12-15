import { describe, expect, test } from "vitest";
import { readCapped } from "../src/body.ts";

describe("plat-read-capped-fractional-max", () => {
  test("plat-read-capped-fractional-max", async () => {
    const req = () => new Request("https://example.test/", { method: "POST", body: "abc" });
    expect(await readCapped(req(), 2.5)).toBe("too_large");
    const ok = await readCapped(req(), 3);
    expect(ok === "too_large" ? -1 : ok.byteLength).toBe(3);
  });
});
