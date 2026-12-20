import { describe, expect, test } from "vitest";
import { createSignIn, emptySignInFields } from "../src/hooks/stepSignIn.ts";
import type { SignInAttempt } from "@thenetwork/core/rules/oneStepPage";

describe("step sign-in security check", () => {
  test("a blank check token does not settle the check as passed", () => {
    const attempts: SignInAttempt[] = [];
    const handlers = createSignIn({
      siteKey: "key", returnPath: "/phone",
      move: (attempt) => { attempts.push(attempt); return undefined; },
      fields: () => emptySignInFields, patch: () => {}, afterVerified: async () => {},
    });
    handlers.onCheckPassed("   ");
    handlers.onCheckPassed(" tok ");
    expect(attempts.map((a) => [a.kind, a.passed])).toEqual([
      ["AttemptSettleCheck", false],
      ["AttemptSettleCheck", true],
    ]);
  });
});
