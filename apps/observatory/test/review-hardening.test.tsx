import { describe, expect, it } from "vitest";
import { store } from "../web/store.ts";
import { approveBlock } from "../web/review.tsx";
type Opp = Parameters<typeof approveBlock>[0];
type MemberView = NonNullable<ReturnType<typeof store.members.get>>;

describe("review.tsx approveBlock unknown-age hardening", () => {
  it("blocks approval when a participant or alternate has an unknown or missing age even without a known minor", () => {
    const prevMembers = new Map(store.members);
    const prevApp = store.app;
    const prevMode = store.mode;
    const prevCanAct = store.canAct;
    const prevCanReview = store.canReview;
    try {
      store.app = "friendship";
      store.mode = "game";
      store.canAct = () => true;
      store.canReview = () => true;
      store.members.clear();
      store.members.set("adult-1", { id: "adult-1", name: "Alex", age: 25, minor: false } as MemberView);
      store.members.set("unknown-1", { id: "unknown-1", name: "Pat", ageUnknown: true, minor: false } as MemberView);

      const baseOpp: Opp = {
        id: "opp-1",
        participants: ["adult-1", "missing-2"],
        review: { queuedAt: 1, deadline: 1000, exceptionReason: "held" },
      } as unknown as Opp;

      expect(approveBlock(baseOpp)).toContain("unknown age");
      expect(approveBlock({ ...baseOpp, participants: ["adult-1", "unknown-1"] })).toContain("unknown age");
      expect(approveBlock({ ...baseOpp, participants: ["adult-1"], alternates: ["missing-alt"] })).toContain("unknown age");

      store.members.set("adult-2", { id: "adult-2", name: "Sam", age: 27, minor: false } as MemberView);
      expect(approveBlock({ ...baseOpp, participants: ["adult-1", "adult-2"] })).toBeUndefined();
    } finally {
      store.members.clear();
      for (const [k, v] of prevMembers) store.members.set(k, v);
      store.app = prevApp;
      store.mode = prevMode;
      store.canAct = prevCanAct;
      store.canReview = prevCanReview;
    }
  });
});
