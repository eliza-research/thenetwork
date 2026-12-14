import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { checksum, migrations } from "../migrate.ts";

describe("db-checksum-lone-cr", () => {
  test("db-checksum-lone-cr", () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("\\r\\n?"); expect(migrations().length).toBeGreaterThan(100);
    expect(migrations()[0]?.id).toBe("0001_network_schema"); expect(checksum("a\r\nb\rc\n")).toBe(checksum("a\nb\nc\n")); expect(checksum("a\rb")).toBe(checksum("a\nb")); expect(checksum("a\nb")).not.toBe(checksum("a\nc"));
  });
});
