import { describe, expect, it } from "vitest";
import { parsePosting } from "../src/jobs.ts";

describe("refused posting pay range", () => {
  it("does not read a refused range as the posting pay", () => {
    const corrected = parsePosting("hiring a data analyst, not $90k-$120k, $130k-$150k, remote");
    expect([corrected.payMin, corrected.payMax]).toEqual([130, 150]);
    const raised = parsePosting("hiring a data analyst, no longer $90k-$120k, now $130k-$150k, remote");
    expect([raised.payMin, raised.payMax]).toEqual([130, 150]);
    const instead = parsePosting("hiring a data analyst, instead of $90k-$120k, $130k-$150k, remote");
    expect([instead.payMin, instead.payMax]).toEqual([130, 150]);
    const notPaying = parsePosting("hiring a data analyst, not paying $90k-$120k, paying $130k-$150k, remote");
    expect([notPaying.payMin, notPaying.payMax]).toEqual([130, 150]);
    const between = parsePosting("hiring a data analyst, salary is not between $90k and $120k, between $130k and $150k, remote");
    expect([between.payMin, between.payMax]).toEqual([130, 150]);
  });

  it("keeps a stated range as it was", () => {
    const stated = parsePosting("hiring a data analyst, $90k-$120k, remote, no sponsorship");
    expect([stated.payMin, stated.payMax]).toEqual([90, 120]);
    const notRemote = parsePosting("hiring a data analyst, not remote, $90k-$120k, hybrid in Brooklyn");
    expect([notRemote.payMin, notRemote.payMax]).toEqual([90, 120]);
  });
});
