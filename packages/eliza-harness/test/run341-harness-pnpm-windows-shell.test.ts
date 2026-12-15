import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-pnpm-windows-shell", () => {
  test("harness-pnpm-windows-shell", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("command.endsWith(\".cmd\")");
    expect(source).toContain("spawnSync");
  });
});
