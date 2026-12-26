import { describe, expect, test } from "vitest";
import { renderSuggestionReview } from "../service/profile-suggestion-review.ts";

const now = Date.UTC(2026, 9, 17, 12);
const owner = { personId: "person-1", app: "ntwrk", chatId: "chat-1" } as never;
const batch = (over: Record<string, unknown>) => ({
  id: "batch1", revision: 1, status: "pending", personId: "person-1", app: "ntwrk", chatId: "chat-1",
  expiresAt: now + 60_000, windowStart: now - 86_400_000, windowEnd: now, timezone: "America/New_York",
  retainOnDisconnect: false, allowedKinds: ["interest"],
  suggestions: [{
    id: "s1", source: "gmail", observedAt: now - 1_000, kind: "interest", value: "climbing",
    tags: [], confidence: 1, scope: "agent_private",
  }],
  ...over,
}) as never;

describe("renderSuggestionReview source window", () => {
  test("a valid batch still renders", () => {
    expect(renderSuggestionReview(batch({}), owner, now)).toContain("climbing");
  });

  test("an unusable source window returns null instead of throwing", () => {
    expect(renderSuggestionReview(batch({ windowStart: Number.NaN }), owner, now)).toBeNull();
    expect(renderSuggestionReview(batch({ windowEnd: 9_000_000_000_000_000 }), owner, now)).toBeNull();
    expect(renderSuggestionReview(batch({ windowStart: now, windowEnd: now - 1 }), owner, now)).toBeNull();
  });
});
