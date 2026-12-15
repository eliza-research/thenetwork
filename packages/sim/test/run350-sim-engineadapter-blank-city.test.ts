import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("sim-engineadapter-blank-city", () => {
  test("sim-engineadapter-blank-city", () => {
    const source = readFileSync(new URL("../src/engineAdapter.ts", import.meta.url), "utf8");
    expect(source).toContain("const city = typeof opts?.city === \"string\" && opts.city.trim() ? opts.city.trim() : undefined;");
    expect(source).toContain("createEngine");
    expect(source).toContain("proposals.filter(p => p.city === city)");
  });
});
