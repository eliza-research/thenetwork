// spec/runtimeUnit.md, "Story: Work from the latest saved network state"
import { describe, expect, test } from "vitest";
import {
  canRecordAction,
  canRecordLoad,
  canRecordRestore,
  canRecordSave,
  engineAttemptAllowed,
  evidenceOwner,
  initial,
  lawBusyTickSkips,
  lawChangedOwnerNeverCommits,
  lawComputingTickSkips,
  lawEventEntryIsItsOwnEvidence,
  lawMemberEntryIsNeverShared,
  lawStaleRunNeverCommits,
  lawUnchangedItemOfUsableRunCommits,
  matchingDisabledByRegistry,
  maxEngineAttempts,
  preparedItemCommits,
  preparedRunUsable,
  recordAction,
  recordLoad,
  recordRestore,
  recordSave,
  sometimesCanSave,
  startupPlan,
  stepSaveFollowsAction,
  tickMayEnter,
  tickMayStartBesideEngine,
  tickMayTryLock,
  tickRepairsProjection,
  tickRunsFollowup,
} from "../../core/src/generated/runtimeUnit.ts";

describe("runtimeUnit lifecycle, lock discipline, and prepared engine commits", () => {
  test("follows load -> optional restore -> action -> single save, and refuses out-of-order saves", () => {
    expect(canRecordLoad(initial)).toBe(true);
    expect(canRecordSave(initial)).toBe(false);

    const withSnap = recordLoad(initial, true);
    expect(withSnap.phase).toBe("RestoringSnapshot");
    expect(canRecordRestore(withSnap)).toBe(true);
    expect(canRecordAction(withSnap)).toBe(false);

    const restored = recordRestore(withSnap);
    expect(restored.phase).toBe("RunningAction");
    const acted = recordAction(restored);
    expect(acted.phase).toBe("SavingState");
    expect(canRecordSave(acted)).toBe(true);
    const saved = recordSave(acted);
    expect(saved.phase).toBe("StateSaved");
    expect(sometimesCanSave(saved)).toBe(true);
    expect(stepSaveFollowsAction(acted, "recordSave", saved)).toBe(true);

    const fresh = recordLoad(initial, false);
    expect(fresh.phase).toBe("RunningAction");
  });

  test("skips busy or computing ticks and bounds engine recomputation attempts", () => {
    expect(tickMayTryLock(true)).toBe(false);
    expect(tickMayTryLock(false)).toBe(true);
    expect(lawBusyTickSkips(true)).toBe(true);
    expect(tickMayEnter(false)).toBe(false);
    expect(tickMayEnter(true)).toBe(true);

    expect(tickMayStartBesideEngine(true)).toBe(false);
    expect(tickMayStartBesideEngine(false)).toBe(true);
    expect(lawComputingTickSkips(true)).toBe(true);
    expect(maxEngineAttempts).toBe(2);
    expect(engineAttemptAllowed(0)).toBe(true);
    expect(engineAttemptAllowed(1)).toBe(true);
    expect(engineAttemptAllowed(2)).toBe(false);
  });

  test("commits prepared engine results only when run inputs match and named owners are unchanged", () => {
    expect(evidenceOwner(true, true)).toBe("EventEvidence");
    expect(evidenceOwner(false, true)).toBe("MemberEvidence");
    expect(evidenceOwner(false, false)).toBe("SharedEvidence");
    expect(lawEventEntryIsItsOwnEvidence(true, false)).toBe(true);
    expect(lawMemberEntryIsNeverShared(false, true)).toBe(true);

    expect(preparedRunUsable(true, true, true)).toBe(true);
    expect(preparedRunUsable(false, true, true)).toBe(false);
    expect(preparedItemCommits(true, ["m1", "m2"], ["m3"])).toBe(true);
    expect(preparedItemCommits(true, ["m1", "m2"], ["m2"])).toBe(false);
    expect(lawChangedOwnerNeverCommits(true, ["m1", "m2"], ["m2"], "m2")).toBe(true);
    expect(lawUnchangedItemOfUsableRunCommits(["m1"], ["m2"])).toBe(true);
    expect(lawStaleRunNeverCommits(true, false, true, ["m1"], [])).toBe(true);

    expect(matchingDisabledByRegistry(false)).toBe(true);
    expect(matchingDisabledByRegistry(true)).toBe(false);
    expect(startupPlan(true)).toBe("RecoverDeliveryQueue");
    expect(startupPlan(false)).toBe("RepairProjection");
    expect(tickRepairsProjection(true, false)).toBe(true);
    expect(tickRepairsProjection(true, true)).toBe(false);
    expect(tickRepairsProjection(false, false)).toBe(false);
    expect(tickRunsFollowup(true, true)).toBe(true);
    expect(tickRunsFollowup(false, true)).toBe(false);
  });
});
