import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PLUGINS, extraSnapshotFiles } from "../build-plugins.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("build-plugins extraSnapshotFiles", () => {
  it("flags leftover entries inside a listed skill, not only whole unlisted skill directories", () => {
    const root = mkdtempSync(join(tmpdir(), "build-plugins-"));
    roots.push(root);
    const built = new Map<string, string>();
    for (const [plugin, p] of Object.entries(PLUGINS)) {
      for (const skill of p.skills) {
        const rel = join(`${plugin}-plugin`, "skills", skill, "SKILL.md");
        built.set(rel, "snapshot");
        mkdirSync(dirname(join(root, rel)), { recursive: true });
        writeFileSync(join(root, rel), "snapshot");
        if (plugin === "openai") {
          const yaml = join(`${plugin}-plugin`, "skills", skill, "agents", "openai.yaml");
          built.set(yaml, "snapshot");
          mkdirSync(dirname(join(root, yaml)), { recursive: true });
          writeFileSync(join(root, yaml), "snapshot");
        }
      }
    }
    expect(extraSnapshotFiles(root, built)).toEqual([]);

    const listed = PLUGINS.claude.skills[0]!;
    const leftover = join("claude-plugin", "skills", listed, "agents", "openai.yaml");
    mkdirSync(dirname(join(root, leftover)), { recursive: true });
    writeFileSync(join(root, leftover), "leftover");
    const outside = join(root, "outside.txt");
    writeFileSync(outside, "outside");
    const link = join("claude-plugin", "skills", listed, "linked.txt");
    symlinkSync(outside, join(root, link));
    const empty = join("claude-plugin", "skills", listed, "empty-dir");
    mkdirSync(join(root, empty), { recursive: true });
    const unlisted = join(root, "openai-plugin", "skills", "not-a-skill");
    mkdirSync(unlisted, { recursive: true });
    writeFileSync(join(unlisted, "SKILL.md"), "stale");

    expect(extraSnapshotFiles(root, built)).toEqual([
      `${leftover} (not in the plugin; delete it)`,
      `${empty} (not in the plugin; delete it)`,
      `${link} (not in the plugin; delete it)`,
      "openai-plugin/skills/not-a-skill (not in the plugin; delete it)",
    ].sort());
  });
});
