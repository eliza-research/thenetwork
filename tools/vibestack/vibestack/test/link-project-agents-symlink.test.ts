import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { linkProjectAgents } from "../skill-links.ts";

function project(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-link-"));
}

describe("linkProjectAgents with symlinked skills", () => {
  test.skipIf(process.platform === "win32")("a symlinked .agents/skills directory still links agent skills", () => {
    const root = project();
    const real = path.join(root, "real-skills");
    fs.mkdirSync(path.join(real, "demo"), { recursive: true });
    fs.writeFileSync(path.join(real, "demo", "SKILL.md"), "# demo\n");
    fs.mkdirSync(path.join(root, ".agents"));
    fs.symlinkSync(real, path.join(root, ".agents", "skills"), "dir");

    const linked = linkProjectAgents(root);

    expect(linked).toContain(".claude/skills");
    expect(fs.statSync(path.join(root, ".claude", "skills", "demo", "SKILL.md")).isFile()).toBe(true);
  });

  test.skipIf(process.platform === "win32")("a symlinked skill entry is linked into an existing agent skills directory", () => {
    const root = project();
    const elsewhere = path.join(root, "elsewhere", "demo");
    fs.mkdirSync(elsewhere, { recursive: true });
    fs.writeFileSync(path.join(elsewhere, "SKILL.md"), "# demo\n");
    const canonical = path.join(root, ".agents", "skills");
    fs.mkdirSync(canonical, { recursive: true });
    fs.symlinkSync(elsewhere, path.join(canonical, "demo"), "dir");
    fs.mkdirSync(path.join(root, ".claude", "skills"), { recursive: true });

    const linked = linkProjectAgents(root);

    expect(linked).toContain(".claude/skills/demo");
    expect(fs.statSync(path.join(root, ".claude", "skills", "demo", "SKILL.md")).isFile()).toBe(true);
  });
});
