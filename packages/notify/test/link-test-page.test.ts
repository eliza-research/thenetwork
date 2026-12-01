import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

test("the deeplink rehearsal lists the unsafe historical case without letting an operator open it", () => {
  const dir = mkdtempSync(join(tmpdir(), "network-deeplink-test-"));
  try {
    const script = fileURLToPath(new URL("../scripts/link-test-page.ts", import.meta.url));
    const pageFile = join(dir, "rehearsal.html");
    execFileSync(process.execPath, ["--import", "tsx", script, pageFile, "+12025550100"]);
    const page = readFileSync(pageFile, "utf8");
    const links = [...page.matchAll(/<a\b[^>]*><b>([A-D]\d)<\/b>/g)].map(match => match[1]);

    expect(page).toContain(">A2<");
    expect(links).toEqual(["A1", "A3", "B1", "B2", "B3", "C1", "C2", "C3", "D1", "D2"]);
    expect(page).not.toContain("https://chatgpt.com/?q=");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
