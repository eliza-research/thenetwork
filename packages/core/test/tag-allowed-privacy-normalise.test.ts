import { describe, expect, test } from "vitest";
import { isTagAllowedInContext, privacyScopeForTag } from "../src/tags/index.ts";
describe("tag allowance and privacy id normalisation", () => {
  test("padded and capitalised tag ids keep allowance and scope", () => {
    expect(isTagAllowedInContext(" Interest:Bouldering ", "Friend", "soft", "explicit_user", true)).toBe(true);
    expect(privacyScopeForTag(" Lifestyle:420_Friendly ")).toBe("agent_private");
    expect(isTagAllowedInContext("interest:not_a_tag", "Friend", "soft", "explicit_user", true)).toBe(false);
  });
});
