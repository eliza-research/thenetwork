import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-readstamp-oversized", () => {
  test("harness-readstamp-oversized", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("statSync(file).size > 65_536"); }
    { expect(source).toContain("readStamp"); }
  });
});
