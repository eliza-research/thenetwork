import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { getRepoDefaultBranch } from "./vibestack-qa.ts";

function repoWithPackedRefs(packed: string): string {
  const root = mkdtempSync(path.join(tmpdir(), "packed-refs-"));
  mkdirSync(path.join(root, ".git"), { recursive: true });
  writeFileSync(path.join(root, ".git", "packed-refs"), packed);
  return root;
}

describe("getRepoDefaultBranch packed-refs line endings", () => {
  test("a CRLF packed-refs still finds the packed main ref", () => {
    const root = repoWithPackedRefs("# pack-refs with: peeled fully-peeled sorted\r\n2222222222222222222222222222222222222222 refs/remotes/origin/main\r\n3333333333333333333333333333333333333333 refs/remotes/origin/topic\r\n");
    expect(getRepoDefaultBranch(root)).toBe("main");
  });
  test("an LF packed-refs with only main still resolves main", () => {
    const root = repoWithPackedRefs("2222222222222222222222222222222222222222 refs/remotes/origin/main\n");
    expect(getRepoDefaultBranch(root)).toBe("main");
  });
});
