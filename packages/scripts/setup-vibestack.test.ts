import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { installCurrent } from "./setup-vibestack.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture(stamp: string | undefined, payload: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), "vibestack-"));
  dirs.push(dir);
  if (stamp !== undefined) writeFileSync(join(dir, ".source"), stamp);
  if (payload) {
    mkdirSync(join(dir, "vibestack", "design"), { recursive: true });
    writeFileSync(join(dir, "vibestack", "design", "project.ts"), "export {};");
  }
  return dir;
}

test("a matching stamp with its payload present is current", () => {
  expect(installCurrent(fixture("abc", true), "abc")).toBe(true);
});

test("a matching stamp whose payload was deleted is not current", () => {
  expect(installCurrent(fixture("abc", false), "abc")).toBe(false);
});

test("a stale or missing stamp is not current", () => {
  expect(installCurrent(fixture("old", true), "abc")).toBe(false);
  expect(installCurrent(fixture(undefined, true), "abc")).toBe(false);
});
