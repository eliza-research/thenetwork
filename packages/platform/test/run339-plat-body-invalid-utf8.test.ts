import { describe, expect, test } from "vitest";
import { readCappedText } from "../src/body.ts";

describe("plat-body-invalid-utf8", () => {
  test("plat-body-invalid-utf8", async () => {
    const req = (bytes: number[]) => new Request("https://example.test/", { method: "POST", body: new Uint8Array(bytes) });
    expect(await readCappedText(req([0xff, 0xfe, 0x61]), 100)).toBe("too_large");
    expect(await readCappedText(req([104, 105]), 100)).toBe("hi");
  });
});
