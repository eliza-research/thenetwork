import { describe, expect, test } from "vitest";
import { PromptCopy } from "../src/components/PromptCopy.tsx";

describe("ui-promptcopy-blank-prompt", () => {
  test("ui-promptcopy-blank-prompt", () => {
    { expect(JSON.stringify(PromptCopy({ prompt: "   ", copy: "CopyReady", canCopy: true }))).not.toContain("\"Copy\""); }
    { expect(JSON.stringify(PromptCopy({ prompt: "Join us", copy: "CopyReady", canCopy: true }))).toContain("Copy"); }
  });
});
