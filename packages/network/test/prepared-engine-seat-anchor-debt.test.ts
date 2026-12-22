import { describe, expect, test } from "vitest";
import { preparedEngine } from "../src/tick-engine.ts";

const makeRequest = (
  members: unknown[],
  opts: { safetyHolds?: unknown[]; exposureDebt?: Record<string, number> } = {},
) => ({
  key: "run-1",
  input: {
    now: 1_000,
    members,
    ...(opts.safetyHolds ? { safetyHolds: opts.safetyHolds } : {}),
    exposureDebt: opts.exposureDebt ?? {},
  },
  config: {},
  deps: {},
}) as never;

describe("preparedEngine seat owner, member anchor, and dropped-proposal exposureDebt guards", () => {
  test("drops a career job-seat proposal when the hiring manager (seatOwner) receives a safety hold during compute", async () => {
    const members = [
      { id: "cand1" },
      { id: "mgr1" },
      { id: "job:post1", seatOwner: "mgr1" },
    ];
    const result = {
      proposals: [{ id: "p1", participants: ["cand1", "job:post1"], alternates: [] }],
      asks: [],
      runLog: { emptyStates: [], exposureDebt: { cand1: 0, mgr1: 0 } },
    } as never;

    const step = preparedEngine({
      request: makeRequest(members, { safetyHolds: [], exposureDebt: { cand1: 4, mgr1: 2 } }),
      result,
    });
    const committed = await step(
      makeRequest(members, {
        safetyHolds: [{ memberId: "mgr1", from: 900, reason: "staff_hold" }],
        exposureDebt: { cand1: 4, mgr1: 2 },
      }),
    );

    expect(committed.proposals).toEqual([]);
    expect(committed.runLog.exposureDebt).toEqual({ cand1: 4, mgr1: 2 });
  });

  test("drops a proposal anchored on a member whose state changed during compute", async () => {
    const members = [{ id: "a" }, { id: "b" }, { id: "host1" }];
    const result = {
      proposals: [
        {
          id: "p-anchor",
          participants: ["a", "b"],
          alternates: [],
          anchor: { type: "member", id: "host1" },
        },
      ],
      asks: [],
      runLog: { emptyStates: [], exposureDebt: { a: 0, b: 0 } },
    } as never;

    const step = preparedEngine({
      request: makeRequest(members, { exposureDebt: { a: 3, b: 5 } }),
      result,
    });
    const committed = await step(
      makeRequest([{ id: "a" }, { id: "b" }, { id: "host1", paused: true }], {
        exposureDebt: { a: 3, b: 5 },
      }),
    );

    expect(committed.proposals).toEqual([]);
    expect(committed.runLog.exposureDebt).toEqual({ a: 3, b: 5 });
  });

  test("restores exposureDebt for an unchanged participant when their only proposal is dropped, while preserving debt for members who keep a committed proposal", async () => {
    const members = [{ id: "a" }, { id: "b" }, { id: "c" }];
    const result = {
      proposals: [
        { id: "p-ab", participants: ["a", "b"], alternates: [] },
        { id: "p-bc", participants: ["b", "c"], alternates: [] },
      ],
      asks: [],
      runLog: { emptyStates: [], exposureDebt: { a: 0, b: 0, c: 0 } },
    } as never;

    // Member a changes: p-ab drops, p-bc commits -> b & c keep committed debt (0), a restores current debt (6).
    const stepPartial = preparedEngine({
      request: makeRequest(members, { exposureDebt: { a: 6, b: 5, c: 4 } }),
      result,
    });
    const partial = await stepPartial(
      makeRequest([{ id: "a", paused: true }, { id: "b" }, { id: "c" }], {
        exposureDebt: { a: 6, b: 5, c: 4 },
      }),
    );
    expect(partial.proposals.map(p => p.id)).toEqual(["p-bc"]);
    expect(partial.runLog.exposureDebt).toEqual({ a: 6, b: 0, c: 0 });

    // Only p-ab exists and a changes -> b has NO committed proposal, so b's debt must restore to 5 (not stay 0).
    const singleResult = {
      proposals: [{ id: "p-ab", participants: ["a", "b"], alternates: [] }],
      asks: [],
      runLog: { emptyStates: [], exposureDebt: { a: 0, b: 0 } },
    } as never;
    const stepDropped = preparedEngine({
      request: makeRequest([{ id: "a" }, { id: "b" }], { exposureDebt: { a: 6, b: 5 } }),
      result: singleResult,
    });
    const dropped = await stepDropped(
      makeRequest([{ id: "a", paused: true }, { id: "b" }], { exposureDebt: { a: 6, b: 5 } }),
    );
    expect(dropped.proposals).toEqual([]);
    expect(dropped.runLog.exposureDebt).toEqual({ a: 6, b: 5 });
  });
});
