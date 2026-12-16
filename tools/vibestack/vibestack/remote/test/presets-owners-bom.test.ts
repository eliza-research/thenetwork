import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { detectTargetPresets } from "../presets.ts";

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe("detectTargetPresets configured owners", () => {
  it("a vibestack.json saved with a BOM still names its owners", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vs-preset-bom-"));
    tmpDirs.push(root);
    fs.mkdirSync(path.join(root, "web"));
    const config = JSON.stringify({ spec: { owners: { web: { dir: "web", lang: "rust" } } } });
    fs.writeFileSync(path.join(root, "vibestack.json"), `\uFEFF${config}`, "utf8");

    const detected = detectTargetPresets(root);
    expect(detected.memoryGb).toBe(8);
    expect(detected.setup).toEqual(["cargo fetch"]);
  });
});
