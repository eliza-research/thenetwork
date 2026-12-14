import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { readJsonl } from "./common.ts";

describe("readJsonl", () => {
  test("a UTF-8 BOM before the first row does not break the read", async () => {
    const dir = mkdtempSync(join(tmpdir(), "read-jsonl-"));
    const file = join(dir, "rows.jsonl");
    writeFileSync(file, "\uFEFF{\"id\":1}\n{\"id\":2}\n", "utf8");
    await expect(readJsonl(file)).resolves.toEqual([{ id: 1 }, { id: 2 }]);
  });

  test("a plain file still reads every non-blank row", async () => {
    const dir = mkdtempSync(join(tmpdir(), "read-jsonl-"));
    const file = join(dir, "rows.jsonl");
    writeFileSync(file, "{\"id\":1}\n\n{\"id\":2}\n", "utf8");
    await expect(readJsonl(file)).resolves.toEqual([{ id: 1 }, { id: 2 }]);
  });
});
