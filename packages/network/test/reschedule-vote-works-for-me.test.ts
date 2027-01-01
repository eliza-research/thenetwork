import { describe, expect, it } from "vitest";
import { parseNaturalReschedule } from "../src/rescheduling.ts";

const nowMs = Date.parse("2026-12-14T15:00:00Z");
const originalAt = Date.parse("2026-12-18T00:00:00Z");
const vote = (body: string) => parseNaturalReschedule(body, { nowMs, originalAt, openRef: "r1" });

describe("reschedule vote wording", () => {
  it("reads that-works-for-me and sounds-good-to-me as yes votes", () => {
    for (const body of ["that works for me", "sounds good to me", "fine with me", "that works", "works for me", "sounds good", "fine by me"]) {
      expect(vote(body)).toEqual({ kind: "vote", ref: "r1", accepted: true });
    }
  });

  it("reads that-doesn't-work-for-me as a no vote", () => {
    for (const body of ["that doesn't work", "that doesn't work for me", "won't work for me", "doesn't work", "keep the original"]) {
      expect(vote(body)).toEqual({ kind: "vote", ref: "r1", accepted: false });
    }
  });

  it("keeps third-person forms unread as votes", () => {
    expect(vote("that works for him")).toBeUndefined();
    expect(vote("sounds good to him")).toBeUndefined();
  });
});
