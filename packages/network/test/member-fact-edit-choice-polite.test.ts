import { describe, expect, it } from "vitest";
import { memberFactCommand } from "../service/member-fact-command.ts";

describe("polite saved-fact edit choice", () => {
  it("reads a confirm or cancel with a polite tail", () => {
    expect(memberFactCommand(`Please confirm fact edit pfc_${"a".repeat(32)}`)).toEqual({
      kind: "confirm", draft: `pfc_${"a".repeat(32)}`,
    });
    expect(memberFactCommand(`pls, cancel fact edit pfc_${"b".repeat(32)}`)).toEqual({
      kind: "cancel", draft: `pfc_${"b".repeat(32)}`,
    });
    expect(memberFactCommand(`CONFIRM FACT EDIT pfc_${"a".repeat(32)} please`)).toEqual({
      kind: "confirm", draft: `pfc_${"a".repeat(32)}`,
    });
    expect(memberFactCommand(`Cancel fact edit pfc_${"b".repeat(32)}, thanks`)).toEqual({
      kind: "cancel", draft: `pfc_${"b".repeat(32)}`,
    });
    expect(memberFactCommand(`confirm fact edit pfc_${"c".repeat(32)}, thank you so much!`)).toEqual({
      kind: "confirm", draft: `pfc_${"c".repeat(32)}`,
    });
  });

  it("keeps non-direct choice texts invalid", () => {
    expect(memberFactCommand(`confirm fact edit pfc_${"a".repeat(32)} please tomorrow`)).toEqual({ kind: "invalid" });
    expect(memberFactCommand(`she said confirm fact edit pfc_${"a".repeat(32)} please`)).toBeUndefined();
    expect(memberFactCommand(`confirm fact edit pfc_${"a".repeat(32)}?`)).toEqual({ kind: "invalid" });
    expect(memberFactCommand(`cancel fact edit pfc_${"b".repeat(32)}, if you can`)).toEqual({ kind: "invalid" });
  });
});
