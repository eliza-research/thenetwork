import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("notify-pg-additem-padded-person", () => {
  test("notify-pg-additem-padded-person", () => {
    { const source = readFileSync(new URL("../src/pg-store.ts", import.meta.url), "utf8"); expect(source).toContain("itemPerson"); }
    { expect(source).toContain("insertItem"); }
  });
});
