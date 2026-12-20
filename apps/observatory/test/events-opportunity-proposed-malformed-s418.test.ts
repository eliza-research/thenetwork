import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
import { RealSource } from "../src/sources/real.ts";
const row = (payload: Record<string, unknown>) => ({ type: "opportunity_proposed", at: 0, payload }) as never;
describe("opportunity-proposed source/kind in event lines", () => {
  test("malformed source/kind fall back to the defaults", () => {
    expect(describeEvent(row({ source: {}, kind: {} })).text).toBe("engine proposed a opportunity");
    expect(describeEvent(row({ source: ["member"], kind: ["dinner"] })).text).toBe("engine proposed a opportunity");
    expect(describeEvent(row({ source: 7, kind: 7 })).text).toBe("engine proposed a opportunity");
    expect(describeEvent(row({ source: "  ", kind: "  " })).text).toBe("engine proposed a opportunity");
    expect(describeEvent(row({})).text).toBe("engine proposed a opportunity");
  });
  test("well-formed source/kind still render", () => {
    expect(describeEvent(row({ source: "member_request", kind: "coffee_chat" })).text).toBe("member request proposed a coffee chat");
  });
});

describe("opportunity-proposed source/kind in the real-mode feed", () => {
  const feedText = (payload: Record<string, unknown>) => {
    const source = new RealSource({ service: false });
    (source as unknown as { loadFeed: (events: unknown[]) => void }).loadFeed([
      { id: 1, at: 0, actor_type: "engine", actor_id: null, type: "opportunity_proposed", object_type: "opportunity", object_id: "proposal-1", payload: { participants: ["member-1"], ...payload } },
    ]);
    return source.store.feed.map(item => item.text);
  };
  test("malformed source/kind fall back to the defaults, participants kept", () => {
    expect(feedText({ source: {}, kind: {} })).toEqual(["engine proposed an opportunity: member-1"]);
    expect(feedText({ source: " \t", kind: "coffee_chat" })).toEqual(["engine proposed coffee chat: member-1"]);
    expect(feedText({ source: "engine", kind: "" })).toEqual(["engine proposed an opportunity: member-1"]);
    expect(feedText({ source: ["engine"], kind: 7 })).toEqual(["engine proposed an opportunity: member-1"]);
  });
  test("well-formed source/kind still render", () => {
    expect(feedText({ source: "member_request", kind: "coffee_chat" })).toEqual(["member request proposed coffee chat: member-1"]);
  });
});
