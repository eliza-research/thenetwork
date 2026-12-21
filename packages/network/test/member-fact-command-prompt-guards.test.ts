import { describe, expect, test } from "vitest";
import {
  memberFactEditPrompt,
  memberFactReply,
  type EditableMemberFactScope,
  type MemberFactChange,
} from "../service/member-fact-command.ts";

const VALID_REF = `pfr_${"a".repeat(32)}`;
const VALID_DRAFT = `pfc_${"b".repeat(32)}`;
const VALID_FACT = { reference: VALID_REF, kind: "interest" as const, value: "climbing" };

describe("memberFactEditPrompt and memberFactReply fail-closed guards", () => {
  test("memberFactEditPrompt rejects non-editable, prototype-key, and unknown scopes", () => {
    const unavailable = memberFactReply("unavailable");
    expect(
      memberFactEditPrompt({
        draft: VALID_DRAFT,
        fact: VALID_FACT,
        change: { kind: "scope", scope: "toString" as unknown as EditableMemberFactScope },
      }),
    ).toBe(unavailable);
    expect(
      memberFactEditPrompt({
        draft: VALID_DRAFT,
        fact: VALID_FACT,
        change: { kind: "scope", scope: "opportunity_specific" as unknown as EditableMemberFactScope },
      }),
    ).toBe(unavailable);
    expect(
      memberFactEditPrompt({
        draft: VALID_DRAFT,
        fact: VALID_FACT,
        change: { kind: "unknown" } as unknown as MemberFactChange,
      }),
    ).toBe(unavailable);
  });

  test("memberFactEditPrompt rejects empty or invisible-only replacement values", () => {
    const unavailable = memberFactReply("unavailable");
    expect(
      memberFactEditPrompt({
        draft: VALID_DRAFT,
        fact: VALID_FACT,
        change: { kind: "correct", value: "   \u200b\u0007   " },
      }),
    ).toBe(unavailable);
  });

  test("memberFactReply uses own-property lookup and falls back to unavailable for inherited keys", () => {
    const unavailable = memberFactReply("unavailable");
    expect(memberFactReply("toString" as unknown as "saved")).toBe(unavailable);
    expect(memberFactReply("constructor" as unknown as "saved")).toBe(unavailable);
    expect(memberFactReply("saved")).toBe("I applied that edit to your saved facts.");
  });
});
