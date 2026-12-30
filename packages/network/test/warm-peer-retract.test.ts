import { describe, expect, test } from "vitest";
import { HOUR, type MemberId } from "@thenetwork/core";
import { groupWarmSharedExternalEventPeers } from "../service/fallback.ts";

const NOW = Date.UTC(2026, 10, 20, 15, 0, 0);
const row = (memberId: string, action: "saved" | "liked" | "dismissed" | "reported_scam", hoursAgo: number, recId = "evt-1") => ({
  appId: "friendship" as const,
  memberId: memberId as MemberId,
  memberAge: 26,
  recId,
  provider: "luma" as const,
  domain: "friendship" as const,
  city: "nyc" as const,
  tags: ["interest:running"],
  action,
  createdAt: NOW - hoursAgo * HOUR,
});
const group = (rows: ReturnType<typeof row>[]) =>
  groupWarmSharedExternalEventPeers(rows, { appId: "friendship", city: "nyc", now: NOW });

describe("warm shared-event peers respect later retract/report", () => {
  test("a member who saves then skips (dismissed) is not paired", () => {
    expect(group([row("m1", "saved", 3), row("m1", "dismissed", 2), row("m2", "liked", 1)])).toEqual([]);
  });

  test("a scam report on the rec blocks the whole group", () => {
    expect(group([
      row("m1", "saved", 3), row("m2", "saved", 2), row("m3", "saved", 2), row("m1", "reported_scam", 1),
    ])).toEqual([]);
  });

  test("saving again after a dismissal re-includes the member", () => {
    const groups = group([row("m1", "dismissed", 3), row("m1", "saved", 2), row("m2", "liked", 1)]);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.memberIds).toEqual(["m1", "m2"]);
  });

  test("save and skip at the same timestamp fail closed in either input order", () => {
    expect(group([row("m1", "saved", 2), row("m1", "dismissed", 2), row("m2", "liked", 1)])).toEqual([]);
    expect(group([row("m1", "dismissed", 2), row("m1", "saved", 2), row("m2", "liked", 1)])).toEqual([]);
  });

  test("save and scam report at the same timestamp fail closed in either input order", () => {
    expect(group([row("m1", "saved", 2), row("m1", "reported_scam", 2), row("m2", "saved", 2)])).toEqual([]);
    expect(group([row("m1", "reported_scam", 2), row("m1", "saved", 2), row("m2", "saved", 2)])).toEqual([]);
  });

  test("dismissing a different rec does not affect this group", () => {
    const groups = group([row("m1", "saved", 3), row("m1", "dismissed", 2, "evt-2"), row("m2", "liked", 1)]);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.memberIds).toEqual(["m1", "m2"]);
  });
});
