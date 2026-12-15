import { describe, expect, test } from "vitest";
import { postingsOf, seatIdOf } from "../src/jobs.ts";

describe("net-postings-corrupt-openings", () => {
  test("net-postings-corrupt-openings", () => {
    const snap = (openings: string) => ({ members: [{ id: seatIdOf("post-1"), seatOwner: "mgr1" }], intents: [{ id: "post-1", memberId: seatIdOf("post-1"), objective: "Hire: Barista", details: "business:job", status: "active" }], facets: [{ id: `${seatIdOf("post-1")}:openings`, tags: [`business:openings:${openings}`] }] }) as never;
    expect(postingsOf(snap("abc"), "mgr1" as never)[0]?.openings).toBe(0);
    expect(postingsOf(snap("-2"), "mgr1" as never)[0]?.openings).toBe(0);
    expect(postingsOf(snap("2.5"), "mgr1" as never)[0]?.openings).toBe(0);
    expect(postingsOf(snap("3"), "mgr1" as never)[0]?.openings).toBe(3);
    expect(postingsOf(snap("1e3"), "mgr1" as never)[0]?.openings).toBe(0); expect(postingsOf(snap("0x10"), "mgr1" as never)[0]?.openings).toBe(0); expect(postingsOf(snap("3.0"), "mgr1" as never)[0]?.openings).toBe(0);
  });
});
