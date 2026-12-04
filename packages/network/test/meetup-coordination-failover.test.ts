// spec/meetupCoordination.md, "Story: Protect anchor failover, quorum cutoffs, and follow-up limits"
import { describe, expect, test } from "vitest";
import {
  anchorFailoverDecision,
  canSendFollowup,
  computeFollowupLocalHour,
  computeFollowupLocalSlot,
  lawAnchorDropReassignedOrCancelled,
  lawFollowupLocalSlotAlwaysInSafeDayHours,
  lawFollowupNeverDuringQuietHoursOrOverCap,
  lawFollowupSlotAlwaysInSafeDayHours,
  lawQuorumOrCleanCancelBeforeCutoff,
} from "../../core/src/generated/meetupCoordination.ts";

describe("meetupCoordination anchor failover, quorum cutoffs, and follow-up limits", () => {
  test("promotes a co-anchor when a backup exists with quorum, and cancels cleanly otherwise", () => {
    const promote = {
      confirmedAnchors: 0,
      backupNetworkMembers: 1,
      totalConfirmed: 3,
      hoursToStart: 30,
      approvedExternalRsvps: 0,
      totalNetworkMembers: 3,
    };
    expect(anchorFailoverDecision(promote)).toBe("promote_co_anchor");
    expect(lawAnchorDropReassignedOrCancelled(promote)).toBe(true);

    const noBackup = { ...promote, backupNetworkMembers: 0 };
    expect(anchorFailoverDecision(noBackup)).toBe("cancel_cleanly");
    expect(lawAnchorDropReassignedOrCancelled(noBackup)).toBe(true);

    const tooSmall = { ...promote, totalConfirmed: 2 };
    expect(anchorFailoverDecision(tooSmall)).toBe("cancel_cleanly");
    expect(lawAnchorDropReassignedOrCancelled(tooSmall)).toBe(true);
  });

  test("cancels at T-24h when quorum is too low and proceeds once quorum is met", () => {
    const lowQuorum = {
      confirmedAnchors: 1,
      backupNetworkMembers: 1,
      totalConfirmed: 2,
      hoursToStart: 24,
      approvedExternalRsvps: 2,
      totalNetworkMembers: 2,
    };
    expect(anchorFailoverDecision(lowQuorum)).toBe("cancel_low_quorum");
    expect(lawQuorumOrCleanCancelBeforeCutoff(lowQuorum)).toBe(true);

    const beforeCutoff = { ...lowQuorum, hoursToStart: 25 };
    expect(anchorFailoverDecision(beforeCutoff)).toBe("proceed");

    const externalQuorum = { ...lowQuorum, approvedExternalRsvps: 3 };
    expect(anchorFailoverDecision(externalQuorum)).toBe("proceed");

    const memberQuorum = { ...lowQuorum, totalNetworkMembers: 3 };
    expect(anchorFailoverDecision(memberQuorum)).toBe("proceed");
  });

  test("schedules post-meetup follow-ups inside safe day hours and enforces opt-out and caps", () => {
    for (let hour = 0; hour <= 23; hour++) {
      expect(lawFollowupSlotAlwaysInSafeDayHours(hour)).toBe(true);
      const slot = computeFollowupLocalHour(hour);
      expect(slot.localHour).toBeGreaterThanOrEqual(9);
      expect(slot.localHour).toBeLessThan(20);
      for (const minute of [0, 15, 30, 45]) {
        expect(lawFollowupLocalSlotAlwaysInSafeDayHours(hour, minute)).toBe(true);
      }
    }
    expect(computeFollowupLocalSlot(21, 15)).toEqual({ localHour: 9, localMinute: 30, nextDay: true });
    expect(computeFollowupLocalSlot(5, 45)).toEqual({ localHour: 9, localMinute: 30, nextDay: false });
    expect(computeFollowupLocalSlot(14, 20)).toEqual({ localHour: 16, localMinute: 20, nextDay: false });

    const valid = {
      optedOut: false,
      inQuietHours: false,
      localHour: 14,
      dailyProactiveCount: 2,
      remindersSent: 1,
      alreadyResponded: false,
    };
    expect(canSendFollowup(valid)).toBe(true);
    expect(canSendFollowup({ ...valid, optedOut: true })).toBe(false);
    expect(canSendFollowup({ ...valid, inQuietHours: true })).toBe(false);
    expect(canSendFollowup({ ...valid, localHour: 8 })).toBe(false);
    expect(canSendFollowup({ ...valid, localHour: 20 })).toBe(false);
    expect(canSendFollowup({ ...valid, dailyProactiveCount: 3 })).toBe(false);
    expect(canSendFollowup({ ...valid, remindersSent: 2 })).toBe(false);
    expect(canSendFollowup({ ...valid, alreadyResponded: true })).toBe(false);
    expect(lawFollowupNeverDuringQuietHoursOrOverCap(valid)).toBe(true);
  });
});
