import { describe, expect, test } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pgBin } from "./lib.ts";

describe("pgBin Homebrew client choice", () => {
  test("the newest installed client wins over an older one", async () => {
    const root = await mkdtemp(join(tmpdir(), "pg-bin-"));
    const saved = process.env.PG_BIN_DIR;
    delete process.env.PG_BIN_DIR;
    try {
      for (const v of [16, 18]) {
        const bin = join(root, `postgresql@${v}`, "bin");
        await mkdir(bin, { recursive: true });
        await writeFile(join(bin, "pg_dump"), "");
      }
      // pg_dump 16 refuses a PG17/18 server; the installed 18 client must be picked.
      expect(pgBin("pg_dump", root)).toBe(join(root, "postgresql@18", "bin", "pg_dump"));
    } finally {
      if (saved === undefined) delete process.env.PG_BIN_DIR;
      else process.env.PG_BIN_DIR = saved;
      await rm(root, { recursive: true, force: true });
    }
  });
});
