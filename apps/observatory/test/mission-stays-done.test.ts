import { expect, test } from "vitest";
import { evaluateMissions } from "../src/scoring.ts";
import type { Mission } from "../src/types.ts";

const ctx = {
  now: 10_000,
  start: 0,
  community: () => undefined,
  newcomer: () => false,
  scores: [],
};

const mission = (done: boolean, doneAt?: number): Mission => ({
  id: "first_spark",
  title: "First spark",
  description: "Get one of your intros accepted.",
  done,
  progress: done ? "1/1" : "0/1",
  doneAt,
});

test("a mission recorded done stays done with its first completion time", () => {
  const prev = [mission(false), mission(true, 1234)];
  const next = evaluateMissions([], ctx, prev).find(m => m.id === "first_spark")!;
  expect(next.done).toBe(true);
  expect(next.doneAt).toBe(1234);
});

test("a mission never recorded done is still evaluated from play", () => {
  const prev = [mission(false), mission(false)];
  const next = evaluateMissions([], ctx, prev).find(m => m.id === "first_spark")!;
  expect(next.done).toBe(false);
  expect(next.doneAt).toBeUndefined();
});
