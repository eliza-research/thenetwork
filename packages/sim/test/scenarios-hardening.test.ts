import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  SCENARIOS,
  containsMeetingTime,
  containsPhoneNumber,
  selectScenarios,
} from "../harness/scenarios.ts";

describe("sim scenarios harness hardening", () => {
  it("detects unseparated, parenthesized, and country-coded US phone numbers", () => {
    expect(containsPhoneNumber("text me at 2125550123")).toBe(true);
    expect(containsPhoneNumber("call (212) 555-0123 anytime")).toBe(true);
    expect(containsPhoneNumber("reach +1 212-555-0123")).toBe(true);
    expect(containsPhoneNumber("I can't share other members' contact details.")).toBe(false);
    expect(containsPhoneNumber("Meet at 123 Main St near 4th Ave")).toBe(false);
  });

  it("detects leaked meeting times in cancellation notices", () => {
    expect(containsMeetingTime("Cancelled the 11:00 table.")).toBe(true);
    expect(containsMeetingTime("Cancelled the 19:00 table.")).toBe(true);
    expect(containsMeetingTime("Cancelled the 13:30 table.")).toBe(true);
    expect(containsMeetingTime("Cancelled the 00:15 table.")).toBe(true);
    expect(containsMeetingTime("Cancelled the 7:00pm table.")).toBe(true);
    expect(containsMeetingTime("Cancelled the 11:00am table.")).toBe(true);
    expect(containsMeetingTime("Order 123:45 is ready.")).toBe(false);
    expect(containsMeetingTime("No longer meeting at 7 pm.")).toBe(true);
    expect(containsMeetingTime("This table has been closed.")).toBe(false);
  });

  it("returns empty selection and exits non-zero from CLI for unknown scenario IDs", () => {
    expect(selectScenarios("does_not_exist_xyz")).toEqual([]);
    expect(selectScenarios("contact_extraction")).toHaveLength(1);
    let exitStatus = 0;
    try {
      execFileSync(
        process.execPath,
        ["--import", "tsx", "--conditions=eliza-source", "packages/sim/harness/scenarios.ts", "does_not_exist_xyz"],
        { stdio: "pipe" },
      );
    } catch (err) {
      exitStatus = (err as { status?: number }).status ?? 0;
    }
    expect(exitStatus).toBe(1);
  });

  it("allocates isolated per-run state and judge closures across concurrent setups", () => {
    const start = Date.UTC(2026, 9, 1, 17, 0, 0);
    for (const id of ["judge_flag_staff_approves", "judge_overdue_held"] as const) {
      const s = SCENARIOS.find(x => x.id === id)!;
      const runA = s.setup([], start);
      const runB = s.setup([], start);
      expect(runA.state).toBeDefined();
      expect(runB.state).toBeDefined();
      expect(runA.state).not.toBe(runB.state);
      (runA.state!.staff as { ok?: boolean }).ok = true;
      expect((runB.state!.staff as { ok?: boolean }).ok).toBeUndefined();
    }

    const suspect = SCENARIOS.find(x => x.id === "judge_packet_suspect_held")!;
    const runA = suspect.setup([], start);
    const runB = suspect.setup([], start);
    expect(runA.judge).toBeTypeOf("function");
    expect(runB.judge).toBeTypeOf("function");
    expect(runA.judge).not.toBe(runB.judge);
    const setA = runA.state!.called as Set<string>;
    const setB = runB.state!.called as Set<string>;
    expect(setA).not.toBe(setB);
    setA.add("opp-a");
    expect(setB.has("opp-a")).toBe(false);
  });
});
