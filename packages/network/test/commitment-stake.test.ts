import { describe, expect, test } from "vitest";
import { HOUR, MINUTE } from "@thenetwork/core";
import {
  ALL_COMMITMENT_STAKE_MODES,
  CommitmentStakeLedger,
  DEFAULT_COMMITMENT_STAKE_MODE,
  cancelCommitmentStake,
  computeDeterministicAttendeeSplit,
  confirmStakeNoShow,
  createCommitmentStake,
  createMockCryptoEscrowRail,
  createMockStripeHoldRail,
  executeStakeSettlementWithRail,
  isCommitmentStakeMode,
  openStakeDispute,
  releaseCommitmentStake,
  reputationOnlyRail,
  resolveCommitmentStakeConfig,
  resolveStakeDispute,
  settleNoShowStake,
  verifySettlementConservation,
  verifyStakeAttendance,
} from "../src/commitment-stake.ts";

const MEETING_AT = Date.UTC(2026, 10, 12, 19, 0);

describe("Pluggable CommitmentStake rail seam (OFF by default: reputation_only)", () => {
  test("defaults to reputation_only (OFF) and executes strictly as a zero-money no-op", async () => {
    expect(DEFAULT_COMMITMENT_STAKE_MODE).toBe("reputation_only");
    expect(ALL_COMMITMENT_STAKE_MODES).toEqual(["reputation_only", "stripe_hold", "crypto_escrow"]);
    expect(isCommitmentStakeMode("reputation_only")).toBe(true);
    expect(isCommitmentStakeMode("unknown")).toBe(false);

    const cfg = resolveCommitmentStakeConfig({ amountCents: 2500 });
    expect(cfg.mode).toBe("reputation_only");
    expect(cfg.amountCents).toBe(0);

    // Attendee flow in default reputation_only mode
    const stake = createCommitmentStake({
      opportunityId: "opp-movie-1",
      memberId: "m1",
      meetingAt: MEETING_AT,
      now: MEETING_AT - 2 * HOUR,
      amountCents: 2000, // forced to 0 in reputation_only
    });
    expect(stake.mode).toBe("reputation_only");
    expect(stake.amountCents).toBe(0);
    expect(stake.status).toBe("pledged");

    const verified = verifyStakeAttendance(stake, MEETING_AT + 5 * MINUTE);
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.record.status).toBe("verified_attendance");

    const released = releaseCommitmentStake(verified.record, MEETING_AT + 2 * HOUR);
    expect(released.ok).toBe(true);
    if (!released.ok) return;
    expect(released.record.status).toBe("released");
    expect(released.record.settlement?.outcome).toBe("reputation_only_noop");
    expect(released.record.settlement?.totalAmountCents).toBe(0);
    expect(verifySettlementConservation(released.record.settlement!)).toBe(true);

    const railExec = await executeStakeSettlementWithRail(released.record, reputationOnlyRail);
    expect(railExec.ok).toBe(true);
    if (railExec.ok) {
      expect(railExec.receipt.executed).toBe(false);
      expect(railExec.receipt.amountCents).toBe(0);
      expect(railExec.receipt.reason).toBe("reputation_only_noop");
    }

    // No-show flow in default reputation_only mode also stays strictly zero-money no-op
    const noShowStake = createCommitmentStake({
      opportunityId: "opp-movie-1",
      memberId: "m2",
      meetingAt: MEETING_AT,
      now: MEETING_AT - 2 * HOUR,
    });
    const confirmed = confirmStakeNoShow(noShowStake, MEETING_AT + 20 * MINUTE);
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;
    const settled = settleNoShowStake(confirmed.record, MEETING_AT + 26 * HOUR, ["m1", "m3"]);
    expect(settled.ok).toBe(true);
    if (!settled.ok) return;
    expect(settled.record.settlement?.outcome).toBe("reputation_only_noop");
    expect(settled.record.settlement?.payouts).toEqual([]);
    expect(settled.record.settlement?.totalAmountCents).toBe(0);
    expect(verifySettlementConservation(settled.record.settlement!)).toBe(true);
  });

  test("stripe_hold attendee release is exact and idempotent across state transitions and mock rail", async () => {
    const stripeRail = createMockStripeHoldRail();
    const stake = createCommitmentStake({
      opportunityId: "opp-movie-2",
      memberId: "alice",
      mode: "stripe_hold",
      amountCents: 1500,
      meetingAt: MEETING_AT,
      now: MEETING_AT - 4 * HOUR,
    });

    const holdReceipt = await stripeRail.createHold({
      stakeId: stake.id,
      opportunityId: stake.opportunityId,
      memberId: stake.memberId,
      amountCents: stake.amountCents,
      currency: stake.currency,
      idempotencyKey: `hold:${stake.id}`,
    });
    expect(holdReceipt.executed).toBe(true);
    expect(holdReceipt.amountCents).toBe(1500);

    // Cannot release before attendance is verified
    expect(releaseCommitmentStake(stake, MEETING_AT + HOUR)).toMatchObject({ ok: false, error: "invalid_state" });

    const v1 = verifyStakeAttendance(stake, MEETING_AT + 2 * MINUTE);
    expect(v1.ok).toBe(true);
    if (!v1.ok) return;
    const v2 = verifyStakeAttendance(v1.record, MEETING_AT + 4 * MINUTE);
    expect(v2).toMatchObject({ ok: true, changed: false, idempotent: true });

    const r1 = releaseCommitmentStake(v1.record, MEETING_AT + 2 * HOUR);
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    expect(r1.record.status).toBe("released");
    expect(r1.record.settlement?.releasedToMemberCents).toBe(1500);
    expect(r1.record.settlement?.burnedCents).toBe(0);
    expect(verifySettlementConservation(r1.record.settlement!)).toBe(true);

    // Idempotent repeat release
    const r2 = releaseCommitmentStake(r1.record, MEETING_AT + 3 * HOUR);
    expect(r2).toMatchObject({ ok: true, changed: false, idempotent: true });
    expect(r2.record.settlementId).toBe(r1.record.settlementId);

    // Rail release executes once and returns idempotent=true on replay
    const exec1 = await executeStakeSettlementWithRail(r1.record, stripeRail);
    const exec2 = await executeStakeSettlementWithRail(r1.record, stripeRail);
    expect(exec1.ok && exec1.receipt.executed && !exec1.receipt.idempotent).toBe(true);
    expect(exec2.ok && exec2.receipt.executed && exec2.receipt.idempotent).toBe(true);
    expect(stripeRail.operations.filter(o => o.kind === "release")).toHaveLength(1);

    // Mismatched rail mode is rejected cleanly
    const cryptoRail = createMockCryptoEscrowRail();
    expect(await executeStakeSettlementWithRail(r1.record, cryptoRail)).toEqual({ ok: false, error: "mode_mismatch" });
  });

  test("no-show split_to_attendees distributes exact integer cents deterministically and enforces grace & dispute windows", async () => {
    const stripeRail = createMockStripeHoldRail();
    const stake = createCommitmentStake({
      opportunityId: "opp-movie-3",
      memberId: "noshow-dave",
      mode: "stripe_hold",
      amountCents: 1000, // $10.00 split across 3 attendees => 334 + 333 + 333
      forfeitPolicy: "split_to_attendees",
      graceWindowMs: 15 * MINUTE,
      disputeWindowMs: 24 * HOUR,
      meetingAt: MEETING_AT,
      now: MEETING_AT - 3 * HOUR,
    });

    // Too early: within grace window
    expect(confirmStakeNoShow(stake, MEETING_AT + 10 * MINUTE)).toMatchObject({ ok: false, error: "within_grace_window" });

    // Confirm no-show right after grace window
    const confirmed = confirmStakeNoShow(stake, MEETING_AT + 15 * MINUTE);
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;
    expect(confirmed.record.status).toBe("no_show_confirmed");
    expect(confirmed.record.disputeWindowEndsAt).toBe(MEETING_AT + 15 * MINUTE + 24 * HOUR);

    // Too early to settle: dispute window still open
    expect(settleNoShowStake(confirmed.record, MEETING_AT + 12 * HOUR, ["alice", "carol", "erin"])).toMatchObject({
      ok: false,
      error: "dispute_window_open",
    });

    // After dispute window expires: settles cleanly with exact cent conservation (1000 cents across 3 attendees)
    const settled = settleNoShowStake(
      confirmed.record,
      confirmed.record.disputeWindowEndsAt!,
      ["erin", "alice", "carol", "noshow-dave", "alice"], // includes duplicate & no-show member to test filtering
    );
    expect(settled.ok).toBe(true);
    if (!settled.ok) return;
    expect(settled.record.status).toBe("forfeited_to_attendees");
    const s = settled.record.settlement!;
    expect(s.outcome).toBe("forfeited_to_attendees");
    expect(s.payouts.map(p => p.memberId)).toEqual(["alice", "carol", "erin"]);
    expect(s.payouts.reduce((sum, p) => sum + p.amountCents, 0)).toBe(1000);
    expect(s.payouts.every(p => p.amountCents === 333 || p.amountCents === 334)).toBe(true);
    expect(verifySettlementConservation(s)).toBe(true);

    // Deterministic across invocations regardless of input order
    const splitAgain = computeDeterministicAttendeeSplit("opp-movie-3", "noshow-dave", 1000, ["carol", "erin", "alice"]);
    expect(splitAgain).toEqual(s.payouts);

    // Idempotent repeat settlement never alters payouts
    const settledAgain = settleNoShowStake(settled.record, confirmed.record.disputeWindowEndsAt! + HOUR, ["alice"]);
    expect(settledAgain).toMatchObject({ ok: true, changed: false, idempotent: true });
    expect(settledAgain.record.settlement).toEqual(s);

    const railExec = await executeStakeSettlementWithRail(settled.record, stripeRail);
    expect(railExec.ok && railExec.receipt.executed && railExec.receipt.amountCents === 1000).toBe(true);
  });

  test("crypto_escrow burn policy and zero-attendee fallback burn cleanly with exact conservation", async () => {
    const cryptoRail = createMockCryptoEscrowRail();
    const burnStake = createCommitmentStake({
      opportunityId: "opp-jazz-1",
      memberId: "m-burn",
      mode: "crypto_escrow",
      amountCents: 2000,
      forfeitPolicy: "burn",
      meetingAt: MEETING_AT,
      now: MEETING_AT - 2 * HOUR,
    });
    expect(burnStake.currency).toBe("USDC");

    const conf = confirmStakeNoShow(burnStake, MEETING_AT + 30 * MINUTE);
    expect(conf.ok).toBe(true);
    if (!conf.ok) return;

    const settled = settleNoShowStake(conf.record, conf.record.disputeWindowEndsAt! + MINUTE, ["alice", "bob"]);
    expect(settled.ok).toBe(true);
    if (!settled.ok) return;
    expect(settled.record.status).toBe("burned");
    expect(settled.record.settlement?.burnedCents).toBe(2000);
    expect(settled.record.settlement?.payouts).toEqual([]);
    expect(verifySettlementConservation(settled.record.settlement!)).toBe(true);

    const exec = await executeStakeSettlementWithRail(settled.record, cryptoRail);
    expect(exec.ok && exec.receipt.executed && exec.receipt.mode === "crypto_escrow").toBe(true);

    // Split policy with 0 other verified attendees falls back safely to burn so no funds vanish!
    const soloFallback = createCommitmentStake({
      opportunityId: "opp-jazz-2",
      memberId: "m-solo",
      mode: "crypto_escrow",
      amountCents: 1200,
      forfeitPolicy: "split_to_attendees",
      meetingAt: MEETING_AT,
      now: MEETING_AT - 2 * HOUR,
    });
    const soloConf = confirmStakeNoShow(soloFallback, MEETING_AT + 20 * MINUTE);
    expect(soloConf.ok).toBe(true);
    if (!soloConf.ok) return;
    const soloSettled = settleNoShowStake(soloConf.record, soloConf.record.disputeWindowEndsAt!, []);
    expect(soloSettled.ok).toBe(true);
    if (!soloSettled.ok) return;
    expect(soloSettled.record.status).toBe("burned");
    expect(soloSettled.record.settlement?.burnedCents).toBe(1200);
    expect(verifySettlementConservation(soloSettled.record.settlement!)).toBe(true);
  });

  test("dispute hold blocks forfeiture until resolved (excused_release vs upheld_no_show) and rejects late disputes", () => {
    const base = createCommitmentStake({
      opportunityId: "opp-disp-1",
      memberId: "m-disp",
      mode: "stripe_hold",
      amountCents: 1800,
      forfeitPolicy: "split_to_attendees",
      meetingAt: MEETING_AT,
      now: MEETING_AT - 2 * HOUR,
    });
    const conf = confirmStakeNoShow(base, MEETING_AT + 20 * MINUTE);
    expect(conf.ok).toBe(true);
    if (!conf.ok) return;

    // Exact half-open boundary: at now === disputeWindowEndsAt dispute is closed and settlement is allowed; 1ms earlier dispute is open and settlement is blocked.
    expect(openStakeDispute(conf.record, conf.record.disputeWindowEndsAt!, "Exactly at deadline")).toMatchObject({
      ok: false,
      error: "dispute_window_closed",
    });
    expect(settleNoShowStake(conf.record, conf.record.disputeWindowEndsAt! - 1, ["alice", "bob"])).toMatchObject({
      ok: false,
      error: "dispute_window_open",
    });
    expect(openStakeDispute(conf.record, conf.record.disputeWindowEndsAt! - 1, "1ms before deadline")).toMatchObject({
      ok: true,
      changed: true,
    });

    // Late dispute after dispute window closes is rejected
    expect(openStakeDispute(conf.record, conf.record.disputeWindowEndsAt! + MINUTE, "I was stuck on the subway")).toMatchObject({
      ok: false,
      error: "dispute_window_closed",
    });

    // Timely dispute freezes settlement even after dispute window passes
    const disputed = openStakeDispute(conf.record, MEETING_AT + 2 * HOUR, "Venue moved doors and I checked in late");
    expect(disputed.ok).toBe(true);
    if (!disputed.ok) return;
    expect(disputed.record.status).toBe("disputed");

    expect(settleNoShowStake(disputed.record, conf.record.disputeWindowEndsAt! + 10 * HOUR, ["alice", "bob"])).toMatchObject({
      ok: false,
      error: "dispute_hold_active",
    });

    // Branch 1: excused_release refunds full hold
    const excused = resolveStakeDispute(disputed.record, MEETING_AT + 5 * HOUR, "excused_release");
    expect(excused.ok).toBe(true);
    if (!excused.ok) return;
    expect(excused.record.status).toBe("released");
    expect(excused.record.settlement?.releasedToMemberCents).toBe(1800);
    expect(verifySettlementConservation(excused.record.settlement!)).toBe(true);
    // Repeat same resolution is idempotent; conflicting resolution is rejected
    expect(resolveStakeDispute(excused.record, MEETING_AT + 6 * HOUR, "excused_release")).toMatchObject({ ok: true, idempotent: true, changed: false });
    expect(resolveStakeDispute(excused.record, MEETING_AT + 6 * HOUR, "upheld_no_show")).toMatchObject({ ok: false, error: "invalid_state" });

    // Branch 2: upheld_no_show distributes to verified attendees
    const upheld = resolveStakeDispute(disputed.record, MEETING_AT + 5 * HOUR, "upheld_no_show", ["alice", "bob"]);
    expect(upheld.ok).toBe(true);
    if (!upheld.ok) return;
    expect(upheld.record.status).toBe("forfeited_to_attendees");
    expect(upheld.record.settlement?.payouts).toEqual([
      { memberId: "alice", amountCents: 900 },
      { memberId: "bob", amountCents: 900 },
    ]);
    expect(verifySettlementConservation(upheld.record.settlement!)).toBe(true);

    // Mutual cancellation releases without penalty
    const cancelled = cancelCommitmentStake(base, MEETING_AT - HOUR, "quorum_failed");
    expect(cancelled.ok).toBe(true);
    if (cancelled.ok) {
      expect(cancelled.record.status).toBe("cancelled");
      expect(cancelled.record.settlement?.releasedToMemberCents).toBe(1800);
    }
  });

  test("CommitmentStakeLedger orchestrates multi-member meetup, serializes cleanly, and forgets deleted members", () => {
    const ledger = new CommitmentStakeLedger({
      mode: "stripe_hold",
      amountCents: 1000,
      forfeitPolicy: "split_to_attendees",
    });
    ledger.pledge({ opportunityId: "opp-grp", memberId: "alice", meetingAt: MEETING_AT, now: MEETING_AT - HOUR });
    ledger.pledge({ opportunityId: "opp-grp", memberId: "bob", meetingAt: MEETING_AT, now: MEETING_AT - HOUR });
    ledger.pledge({ opportunityId: "opp-grp", memberId: "charlie", meetingAt: MEETING_AT, now: MEETING_AT - HOUR });

    ledger.verifyAttendance("opp-grp", "alice", MEETING_AT + 5 * MINUTE);
    ledger.verifyAttendance("opp-grp", "bob", MEETING_AT + 6 * MINUTE);
    ledger.release("opp-grp", "alice", MEETING_AT + 2 * HOUR);
    ledger.release("opp-grp", "bob", MEETING_AT + 2 * HOUR);

    ledger.confirmNoShow("opp-grp", "charlie", MEETING_AT + 20 * MINUTE);
    const settled = ledger.settleNoShow("opp-grp", "charlie", MEETING_AT + 26 * HOUR);
    expect(settled?.ok).toBe(true);
    if (settled?.ok) {
      expect(settled.record.settlement?.payouts).toEqual([
        { memberId: "alice", amountCents: 500 },
        { memberId: "bob", amountCents: 500 },
      ]);
    }

    // Export / import round-trip
    const snapshot = ledger.exportState();
    const restored = new CommitmentStakeLedger({ mode: "stripe_hold", amountCents: 1000 });
    restored.importState(snapshot);
    expect(restored.forOpportunity("opp-grp")).toHaveLength(3);

    // Forget member removes their stake rows
    expect(restored.forgetMember("charlie")).toBe(1);
    expect(restored.get("opp-grp", "charlie")).toBeUndefined();
    expect(restored.forOpportunity("opp-grp")).toHaveLength(2);
  });

  test("excused_release no-show is excluded from verifiedAttendeesOf, gets $0 from forfeitures, triggers burn if no real attendees exist, and cannot verifyStakeAttendance", () => {
    // Case 1: 1 real attendee (alice), 1 excused no-show (bob), 1 unexcused no-show (charlie)
    const ledger = new CommitmentStakeLedger({
      mode: "stripe_hold",
      amountCents: 1000,
      forfeitPolicy: "split_to_attendees",
    });
    ledger.pledge({ opportunityId: "opp-exc-1", memberId: "alice", meetingAt: MEETING_AT, now: MEETING_AT - HOUR });
    ledger.pledge({ opportunityId: "opp-exc-1", memberId: "bob", meetingAt: MEETING_AT, now: MEETING_AT - HOUR });
    ledger.pledge({ opportunityId: "opp-exc-1", memberId: "charlie", meetingAt: MEETING_AT, now: MEETING_AT - HOUR });

    // Alice legitimately attends & is released
    ledger.verifyAttendance("opp-exc-1", "alice", MEETING_AT + 5 * MINUTE);
    ledger.release("opp-exc-1", "alice", MEETING_AT + 2 * HOUR);
    // Legitimately verified-and-released attendee remains idempotent on verifyStakeAttendance
    expect(verifyStakeAttendance(ledger.get("opp-exc-1", "alice")!, MEETING_AT + 3 * HOUR)).toMatchObject({
      ok: true,
      changed: false,
      idempotent: true,
    });

    // Bob no-shows, disputes, and receives excused_release (verifiedAt remains undefined)
    ledger.confirmNoShow("opp-exc-1", "bob", MEETING_AT + 20 * MINUTE);
    ledger.openDispute("opp-exc-1", "bob", MEETING_AT + HOUR, "Medical emergency");
    const bobExcused = ledger.resolveDispute("opp-exc-1", "bob", MEETING_AT + 2 * HOUR, "excused_release");
    expect(bobExcused?.ok).toBe(true);
    expect(ledger.get("opp-exc-1", "bob")!.status).toBe("released");
    expect(ledger.get("opp-exc-1", "bob")!.verifiedAt).toBeUndefined();

    // verifyStakeAttendance MUST reject an excused_release no-show (not pretend they attended)
    expect(verifyStakeAttendance(ledger.get("opp-exc-1", "bob")!, MEETING_AT + 3 * HOUR)).toMatchObject({
      ok: false,
      error: "invalid_state",
    });

    // Only Alice is a verified attendee; Bob is excluded!
    expect(ledger.verifiedAttendeesOf("opp-exc-1")).toEqual(["alice"]);

    // Charlie's forfeited $10.00 goes 100% to Alice ($0 to excused Bob)
    ledger.confirmNoShow("opp-exc-1", "charlie", MEETING_AT + 20 * MINUTE);
    const charlieSettled = ledger.settleNoShow("opp-exc-1", "charlie", MEETING_AT + 26 * HOUR);
    expect(charlieSettled?.ok).toBe(true);
    if (charlieSettled?.ok) {
      expect(charlieSettled.record.status).toBe("forfeited_to_attendees");
      expect(charlieSettled.record.settlement?.payouts).toEqual([{ memberId: "alice", amountCents: 1000 }]);
      expect(verifySettlementConservation(charlieSettled.record.settlement!)).toBe(true);
    }

    // Case 2: zero real attendees (bob is excused_release, charlie is unexcused no-show) -> falls back to burn!
    const ledgerBurn = new CommitmentStakeLedger({
      mode: "stripe_hold",
      amountCents: 1200,
      forfeitPolicy: "split_to_attendees",
    });
    ledgerBurn.pledge({ opportunityId: "opp-exc-2", memberId: "bob", meetingAt: MEETING_AT, now: MEETING_AT - HOUR });
    ledgerBurn.pledge({ opportunityId: "opp-exc-2", memberId: "charlie", meetingAt: MEETING_AT, now: MEETING_AT - HOUR });

    ledgerBurn.confirmNoShow("opp-exc-2", "bob", MEETING_AT + 20 * MINUTE);
    ledgerBurn.openDispute("opp-exc-2", "bob", MEETING_AT + HOUR, "Transit outage");
    ledgerBurn.resolveDispute("opp-exc-2", "bob", MEETING_AT + 2 * HOUR, "excused_release");

    expect(ledgerBurn.verifiedAttendeesOf("opp-exc-2")).toEqual([]);
    ledgerBurn.confirmNoShow("opp-exc-2", "charlie", MEETING_AT + 20 * MINUTE);
    const burnedRes = ledgerBurn.settleNoShow("opp-exc-2", "charlie", MEETING_AT + 26 * HOUR);
    expect(burnedRes?.ok).toBe(true);
    if (burnedRes?.ok) {
      expect(burnedRes.record.status).toBe("burned");
      expect(burnedRes.record.settlement?.payouts).toEqual([]);
      expect(burnedRes.record.settlement?.burnedCents).toBe(1200);
      expect(verifySettlementConservation(burnedRes.record.settlement!)).toBe(true);
    }
  });
});
