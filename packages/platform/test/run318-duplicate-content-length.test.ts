import { describe, expect, test } from "vitest";
import { readCapped } from "../src/body.ts";

describe("duplicate-content-length", () => {
  test("duplicate-content-length", () => {
    const req = (cl: string) => new Request("http://x.test/", { method: "POST", headers: { "content-length": cl }, body: "hello" });
    await expect(readCapped(req("5, 6"), 10)).resolves.toBe("too_large");
    const ok = await readCapped(req("5, 5"), 10);
    expect(ok).not.toBe("too_large");
  });
});
