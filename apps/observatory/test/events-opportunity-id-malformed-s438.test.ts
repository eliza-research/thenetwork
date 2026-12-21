import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
describe("opportunity id in event lines", () => {
  test("a malformed or blank opportunity id is not stated", () => {
    expect(describeEvent({ type: "member_joined", at: 0, payload: { oppId: {} } } as never).opportunityId).toBeUndefined();
    expect(describeEvent({ type: "member_joined", at: 0, payload: { proposalId: "  " } } as never).opportunityId).toBeUndefined();
    expect(describeEvent({ type: "member_joined", at: 0, object_type: "opportunity", object_id: "  ", payload: {} } as never).opportunityId).toBeUndefined();
  });
  test("a well-formed opportunity id still reads", () => {
    expect(describeEvent({ type: "member_joined", at: 0, payload: { oppId: "opp-1" } } as never).opportunityId).toBe("opp-1");
    expect(describeEvent({ type: "member_joined", at: 0, object_type: "opportunity", object_id: "opp-2", payload: {} } as never).opportunityId).toBe("opp-2");
  });
});
