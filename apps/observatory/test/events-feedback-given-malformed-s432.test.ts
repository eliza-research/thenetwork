import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
import { RealSource } from "../src/sources/real.ts";
import { shapeState } from "../src/shape.ts";
describe("feedback given events", () => {
  test("a malformed actor id is not stated as an object", () => {
    const out = describeEvent({ type: "feedback_given", at: 0, actor_id: {} } as never);
    expect(out.text).toBe("A member gave feedback");
  });
  test("a blank actor id is not stated as empty", () => {
    const out = describeEvent({ type: "feedback_given", at: 0, actor_id: "  " } as never);
    expect(out.text).toBe("A member gave feedback");
  });
  test("a well-formed id still reads as named", () => {
    const out = describeEvent({ type: "feedback_given", at: 0, actor_id: "Ana" } as never);
    expect(out.text).toBe("Ana gave feedback");
  });
});
describe("feedback given in the full activity feed", () => {
  test("a whitespace-only feedback actor is named as a member, not blank", () => {
    const source = new RealSource({ service: false });
    const row = {
      id: "1", at: 0, actor_type: "member", actor_id: "  ", type: "feedback_given",
      object_type: "opportunity", object_id: "feedback-plan", payload: {},
    };
    (source as unknown as { loadFeed(rows: unknown[]): void }).loadFeed([row]);
    expect(shapeState(source.state(), "full", false).feed.map(event => event.text))
      .toEqual(["A member gave feedback"]);
  });
});
