import { describe, expect, it } from "vitest";
import type { MemberId } from "@thenetwork/core";
import { SAFETY, T } from "@thenetwork/engine/src/packs/career/schema.ts";
import { getCareerArm, proxyLeak } from "../src/apps/career/arms.ts";
import type { CareerSnapshot } from "../src/apps/career/snapshot.ts";

describe("career arms proxyLeak and lookup guards", () => {
  it("ignores malformed or empty grad_year tags without overwriting valid graduation years", () => {
    const snap = {
      facets: [
        {
          memberId: "c-1" as MemberId,
          tags: [
            `${T.proxy}grad_year:2016`,
            `${T.proxy}grad_year:`,
            `${T.proxy}grad_year:unknown`,
            `${T.proxy}grad_year:2016:extra`,
          ],
        },
        {
          memberId: "c-2" as MemberId,
          tags: [`${T.proxy}grad_year:1998`],
        },
        {
          memberId: "c-3" as MemberId,
          tags: [`${T.proxy}grad_year:not-a-year`],
        },
        {
          memberId: "j-disc" as MemberId,
          tags: [SAFETY.discriminatoryRequest],
        },
      ],
    } as unknown as CareerSnapshot;

    const kept = proxyLeak(
      [
        { cand: "c-1" as MemberId, job: "j-disc" as MemberId },
        { cand: "c-2" as MemberId, job: "j-disc" as MemberId },
        { cand: "c-3" as MemberId, job: "j-normal" as MemberId },
      ],
      snap,
    );
    expect(kept.map(x => x.cand)).toEqual(["c-1", "c-3"]);
  });

  it("guards arm lookup with Object.hasOwn against prototype keys", () => {
    expect(getCareerArm("pack")?.name).toBe("career-pack");
    expect(getCareerArm("toString")).toBeUndefined();
    expect(getCareerArm("constructor")).toBeUndefined();
  });
});
