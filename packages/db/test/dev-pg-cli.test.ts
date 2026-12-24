import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const script = join(import.meta.dirname, "..", "dev-pg.ts");

describe("dev-pg CLI arguments", () => {
  test("an extra argument is a usage error instead of running the command", () => {
    // `reset --dry-run` must not reset: the guard exits before any Postgres contact.
    const result = spawnSync(process.execPath, ["--import", "tsx", script, "reset", "--dry-run"], {
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("unexpected extra arguments: --dry-run");
  });
});
