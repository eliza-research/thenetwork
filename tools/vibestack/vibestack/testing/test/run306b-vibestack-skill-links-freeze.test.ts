import { describe, expect, test } from "vitest";
import { GENERATED_AGENT_DIRECTORIES, GENERATED_AGENT_IGNORES, IN_REPO_WORKTREES, TOOL_IGNORE_DIRS } from "../../skill-links.ts";

describe("vibestack skill-links tables", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(TOOL_IGNORE_DIRS)).toBe(true);
    expect(Object.isFrozen(GENERATED_AGENT_DIRECTORIES)).toBe(true);
    expect(Object.isFrozen(IN_REPO_WORKTREES)).toBe(true);
    expect(Object.isFrozen(GENERATED_AGENT_IGNORES)).toBe(true);
  });
});
