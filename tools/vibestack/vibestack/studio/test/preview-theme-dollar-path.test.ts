import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadThemeCss } from "../src/preview.ts";

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const colorNames = [
  "background", "foreground", "card", "card-foreground", "popover", "popover-foreground",
  "primary", "primary-foreground", "secondary", "secondary-foreground", "muted", "muted-foreground",
  "accent", "accent-foreground", "destructive", "destructive-foreground", "border", "input", "ring", "ok", "warn", "info",
];

describe("loadThemeCss under a project path holding a dollar sequence", () => {
  it("writes the @source path as written instead of reading $& as a replacement pattern", () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "preview-theme-"));
    tmpDirs.push(parent);
    const root = path.join(parent, "a$&b");
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    const colors = Object.fromEntries(colorNames.map((name) => [name, "oklch(0.5 0 0)"]));
    fs.writeFileSync(path.join(root, "tokens.json"), JSON.stringify({
      color: { light: colors, dark: colors },
      radius: "8px",
      font: { sans: "sans-serif", mono: "monospace" },
    }));

    const css = loadThemeCss(root, [], true);

    expect(css).toContain(`@source "${path.join(root, "src").replaceAll("\\", "/")}";`);
    expect(css).not.toContain('@import "./tokens.css";');
  });
});
