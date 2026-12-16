import { describe, expect, test } from "vitest";
import { inviteReviewCommand } from "../src/invitation.ts";

const ref = `mir_${"a".repeat(32)}`;

describe("inviteReviewCommand courtesy forms", () => {
  test("please/thanks around the command still resolve the reference", () => {
    expect(inviteReviewCommand(`check invite ${ref}`)).toBe(ref);
    expect(inviteReviewCommand(`please check invite ${ref}`)).toBe(ref);
    expect(inviteReviewCommand(`check invite ${ref}, please`)).toBe(ref);
    expect(inviteReviewCommand(`check invite ${ref} thanks`)).toBe(ref);
  });
  test("questions and extra words stay uncommanded", () => {
    expect(inviteReviewCommand(`check invite ${ref}?`)).toBeUndefined();
    expect(inviteReviewCommand(`please check invite ${ref} now`)).toBeUndefined();
    expect(inviteReviewCommand("check invite please")).toBeUndefined();
  });
});
