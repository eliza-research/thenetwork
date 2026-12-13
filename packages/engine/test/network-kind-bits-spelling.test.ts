import { describe, expect, test } from "vitest";
import { networkKindBits } from "../src/packs/network/copy.ts";
describe("networkKindBits spelling", () => {
  test("padded capitalised kind, role and lane read the same", () => {
    expect(networkKindBits({ kind: " newcomer_welcome ", roles: { me: " Newcomer " } }, "me"))
      .toEqual(["A low-key way to meet a few friendly members in your first weeks."]);
    expect(networkKindBits({ kind: "intro", lane: " Exchange ", roles: {} }, "me")[0]).toContain("Both listings line up");
    expect(networkKindBits({ kind: " Second_Encounter ", roles: {} }, "me"))
      .toEqual(["You both enjoyed meeting last time."]);
  });
});
