import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { FileAudit } from "../src/staff.ts";

describe("audit list limit", () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  test("a negative or fractional limit is clamped instead of returning almost the whole audit file", async () => {
    dir = await mkdtemp(join(tmpdir(), "obs-audit-limit-"));
    const audit = new FileAudit(join(dir, "audit"));
    for (let i = 0; i < 5; i++) {
      await audit.write({ at: 1_700_000_000_000 + i, actor: "staff@example.org", roles: ["admin"], action: `read_${i}`, ok: true });
    }
    expect((await audit.list({ limit: 2 })).map(e => e.action)).toEqual(["read_4", "read_3"]);
    expect((await audit.list({ limit: -1 })).map(e => e.action)).toEqual(["read_4"]);
    expect((await audit.list({ limit: 1.5 })).map(e => e.action)).toEqual(["read_4"]);
    expect((await audit.list({ limit: 0 })).map(e => e.action)).toEqual(["read_4"]);
    await audit.close();
  });

  test("a failed first mkdir is retried on the next write instead of failing every later write", async () => {
    dir = await mkdtemp(join(tmpdir(), "obs-audit-mkdir-"));
    await writeFile(join(dir, "audit"), "not a directory");
    const audit = new FileAudit(join(dir, "audit"));
    await expect(audit.write({ at: 1_700_000_000_000, actor: "staff@example.org", roles: ["admin"], action: "first", ok: true })).rejects.toThrow();
    await rm(join(dir, "audit"));
    await audit.write({ at: 1_700_000_000_001, actor: "staff@example.org", roles: ["admin"], action: "second", ok: true });
    expect((await audit.list()).map((e) => e.action)).toEqual(["second"]);
    await audit.close();
  });
});
