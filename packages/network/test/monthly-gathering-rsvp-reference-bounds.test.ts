import { describe, expect, test } from "vitest";
import { APPS } from "@thenetwork/platform/apps";
import {
  gatheringRsvpCommand,
  gatheringRsvpKey,
  gatheringRsvpReference,
  gatheringRsvpRoster,
  saveGatheringRsvp,
} from "../service/monthly-gathering-rsvp.ts";

describe("monthly-gathering-rsvp reference encoding and query bounds", () => {
  test("gatheringRsvpReference encodes uppercase UUIDs identically to lowercase UUIDs without corrupting hex A-F", () => {
    const lower = "01234567-89ab-4cde-8f01-23456789abcd";
    const upper = lower.toUpperCase();

    const lowerRef = gatheringRsvpReference(lower);
    const upperRef = gatheringRsvpReference(upper);

    expect(upperRef).toBe(lowerRef);
    expect(gatheringRsvpKey(upperRef, "1")).toEqual({ id: lower, revision: 1 });
    expect(gatheringRsvpCommand(`RSVP GATHERING ${upperRef} 2 YES WITH GROUPING`)).toEqual({
      id: lower,
      revision: 2,
      choice: "grouping",
    });
  });

  test("gatheringRsvpRoster and saveGatheringRsvp fail closed on revisions above INT4 max or non-finite timestamps before touching SQL", async () => {
    let sqlCalls = 0;
    const tx = (() => {
      sqlCalls += 1;
      throw new Error("SQL should not be called for invalid bounds");
    }) as unknown as Parameters<typeof gatheringRsvpRoster>[0];
    const accounts = {} as Parameters<typeof gatheringRsvpRoster>[1];
    const id = "01234567-89ab-4cde-8f01-23456789abcd";
    const now = Date.UTC(2026, 10, 21, 15);

    expect(await gatheringRsvpRoster(tx, accounts, APPS.ntwrk, { id, revision: 2_147_483_648 }, now)).toBeUndefined();
    expect(await gatheringRsvpRoster(tx, accounts, APPS.ntwrk, { id, revision: 1 }, Number.NaN)).toBeUndefined();
    expect(await saveGatheringRsvp(
      tx,
      accounts,
      { app: APPS.ntwrk, memberId: "ntwrk_m1", e164: "+12125550100" },
      { id, revision: 2_147_483_648, choice: "attending" },
      { id: "turn-1", at: now },
      now,
    )).toBeUndefined();
    expect(await saveGatheringRsvp(
      tx,
      accounts,
      { app: APPS.ntwrk, memberId: "ntwrk_m1", e164: "+12125550100" },
      { id, revision: 1, choice: "attending" },
      { id: "turn-1", at: Number.NaN },
      now,
    )).toBeUndefined();
    expect(sqlCalls).toBe(0);
  });
});
