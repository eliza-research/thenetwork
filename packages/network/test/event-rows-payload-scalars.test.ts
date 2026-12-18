import { describe, expect, test } from "vitest";
import type { RunRecord } from "@thenetwork/core";
import { eventOf, membersOf } from "../service/event-rows.ts";

const log = (kind: string, detail: Record<string, unknown>) =>
  eventOf({ type: "network_log", t: 1_760_000_000_000, kind, detail } as unknown as RunRecord);

describe("stored event payloads hold scalars and string lists only", () => {
  test("a capitalised text key and non-string edited or participant entries are not stored", () => {
    const row = log("review_decision", {
      Text: "member words", BODY: "more words", Message: "again",
      edited: ["name", { text: "member words" }, 42],
      proposal: { id: "opp-1", participants: ["m-1", { text: "member words" }, 42], kind: { text: "x" }, category: "events" },
      reviewer: "staff-1",
    });
    expect(row?.payload).toEqual({
      participants: ["m-1"], kind: null, category: "events", oppId: "opp-1", reviewer: "staff-1", edited: ["name"],
    });
    expect(row?.object_type).toBe("opportunity");
    expect(row?.object_id).toBe("opp-1");
    expect(row?.actor_id).toBe("staff-1");
  });

  test("a numeric opportunity id does not become the row object, and non-finite numbers are dropped", () => {
    const row = log("probe_started", { oppId: 42, memberId: "m-2", score: Number.NaN, ratio: Infinity, count: 3 });
    expect(row?.object_type).toBe("member");
    expect(row?.object_id).toBe("m-2");
    expect(row?.payload).toEqual({ oppId: 42, memberId: "m-2", count: 3 });
  });

  test("membersOf names only non-empty string ids", () => {
    expect(membersOf({
      actor_type: "agent", actor_id: null, object_type: null, object_id: null,
      payload: { memberId: "", participants: ["m-1", 42, null, ""], members: [{ id: "m-2" }, "m-3"] },
    })).toEqual(["m-1", "m-3"]);
  });
});
