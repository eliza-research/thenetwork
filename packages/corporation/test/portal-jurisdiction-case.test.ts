import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { HiringComplianceEngine } from "../src/hiring/engine.ts";
import { handleNtwrkWorkPortalRequest } from "../src/hiring/portal.ts";

const notice = async (jurisdiction: string) => {
  const engine = new HiringComplianceEngine({ clock: new SimClock(Date.UTC(2026, 10, 2, 14)) });
  const res = await handleNtwrkWorkPortalRequest(engine, {
    method: "POST",
    path: "/ntwrk-work/candidates/notice",
    body: { candidateId: "cand-1", candidateAge: 30, jurisdiction },
  });
  return res?.body.notice as { jurisdiction?: string } | undefined;
};

describe("portal candidate notice jurisdiction", () => {
  test("a capitalised jurisdiction records the notice under that jurisdiction", async () => {
    expect((await notice("CO"))?.jurisdiction).toBe("co");
    expect((await notice("US_OTHER"))?.jurisdiction).toBe("us_other");
  });

  test("canonical and unknown jurisdictions keep their meaning", async () => {
    expect((await notice("co"))?.jurisdiction).toBe("co");
    expect((await notice("bogus"))?.jurisdiction).toBe("nyc");
  });
});
