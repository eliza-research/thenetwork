import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-stamp-nonregular", () => {
  test("harness-stamp-nonregular", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("lstatSync(file).isFile()");
    expect(source).toContain("readStamp");
  });
});
