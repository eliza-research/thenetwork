import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { recordPageFiles, verifyPageFiles } from "../pack-page.ts";

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("recordPageFiles with symlinks in the public directory", () => {
  it("records real files only, so a loop or an outside link cannot break the manifest", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pack-page-"));
    tmpDirs.push(root);
    const page = path.join(root, "page");
    const pub = path.join(root, "public");
    fs.mkdirSync(path.join(page, "sub"), { recursive: true });
    fs.mkdirSync(path.join(pub, "sub"), { recursive: true });
    fs.writeFileSync(path.join(page, "index.html"), "<html></html>");
    fs.writeFileSync(path.join(page, "sub", "app.js"), "export {};");
    fs.writeFileSync(path.join(pub, "index.html"), "<html></html>");
    fs.writeFileSync(path.join(pub, "sub", "app.js"), "export {};");
    fs.symlinkSync("..", path.join(pub, "sub", "loop"));
    fs.symlinkSync(path.join(root, "outside.txt"), path.join(pub, "outside.txt"));
    fs.writeFileSync(path.join(root, "outside.txt"), "outside");

    recordPageFiles(page, ["index.html"], pub);

    expect(JSON.parse(fs.readFileSync(`${page}.files.json`, "utf8"))).toEqual(["index.html", "sub/app.js"]);
    expect(verifyPageFiles(page)).toEqual(["index.html", "sub/app.js"]);
  });
});
