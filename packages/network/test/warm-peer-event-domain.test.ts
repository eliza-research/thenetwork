import { describe, expect, test } from "vitest";
import type { MemberId } from "@thenetwork/core";
import { groupWarmSharedExternalEventPeers, type ExternalFeedbackPeerRow } from "../service/fallback.ts";

const NOW = Date.UTC(2026, 10, 20, 15, 0, 0);

function row(memberId: string, domain: ExternalFeedbackPeerRow["domain"], recId: string): ExternalFeedbackPeerRow {
  return {
    appId: "career",
    memberId: memberId as MemberId,
    memberAge: 30,
    recId,
    provider: "public_ats",
    domain,
    city: "nyc",
    tags: [],
    action: "saved",
    createdAt: NOW - 3_600_000,
  };
}

describe("groupWarmSharedExternalEventPeers domain gate", () => {
  test("a saved job or classified is not a shared event", () => {
    const groups = groupWarmSharedExternalEventPeers(
      [
        row("m1", "career", "job-1"),
        row("m2", "career", "job-1"),
        row("m3", "exchange", "listing-1"),
        row("m4", "exchange", "listing-1"),
      ],
      { appId: "career", city: "nyc", now: NOW },
    );
    expect(groups).toEqual([]);
  });

  test("friendship and love event saves still pair", () => {
    const groups = groupWarmSharedExternalEventPeers(
      [
        row("m1", "friendship", "evt-1"),
        row("m2", "friendship", "evt-1"),
        row("m3", "love", "singles-1"),
        row("m4", "love", "singles-1"),
      ],
      { appId: "career", city: "nyc", now: NOW },
    );
    expect(groups.map(g => g.recId).sort()).toEqual(["evt-1", "singles-1"]);
  });
});
