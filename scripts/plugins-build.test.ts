import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PLUGINS, extraSnapshotFiles } from "../plugins/build.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("plugins/build extraSnapshotFiles", () => {
  it("flags leftover files inside a listed skill, not only whole unlisted skill directories", () => {
    const root = mkdtempSync(join(tmpdir(), "plugins-build-"));
    roots.push(root);
    const built = new Map<string, string>();
    for (const [plugin, p] of Object.entries(PLUGINS)) {
      for (const skill of p.skills) {
        const rel = join(plugin, "skills", skill, "SKILL.md");
        built.set(rel, "snapshot");
        mkdirSync(dirname(join(root, rel)), { recursive: true });
        writeFileSync(join(root, rel), "snapshot");
      }
    }
    expect(extraSnapshotFiles(root, built)).toEqual([]);

    const listed = PLUGINS.claude.skills[0]!;
    const leftover = join("claude", "skills", listed, "agents", "openai.yaml");
    mkdirSync(dirname(join(root, leftover)), { recursive: true });
    writeFileSync(join(root, leftover), "leftover");
    const unlisted = join(root, "openai", "skills", "not-a-skill");
    mkdirSync(unlisted, { recursive: true });
    writeFileSync(join(unlisted, "SKILL.md"), "stale");

    expect(extraSnapshotFiles(root, built)).toEqual([
      `${leftover} (not in the plugin; delete it)`,
      "openai/skills/not-a-skill (not in the plugin; delete it)",
    ]);
  });
});
