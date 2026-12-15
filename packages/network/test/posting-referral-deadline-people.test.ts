import { describe, expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

describe("posting referral and application-deadline people counts", () => {
  test("a referral count is not the opening count", () => {
    expect(parsePosting("We're hiring a data analyst, refer 3 people, 2 openings, $90k-$120k, remote"))
      .toMatchObject({ title: "data analyst", openings: 2, payMin: 90, payMax: 120, mode: "remote" });
    expect(parsePosting("We're hiring 2 data analysts, refer 3 people, $90k-$120k, remote").openings).toBe(2);
    expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, each employee can refer two people").openings)
      .toBeUndefined();
  });

  test("an application cap is not the opening count", () => {
    expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, we close applications after 20 people apply").openings)
      .toBeUndefined();
    expect(parsePosting("We're hiring a data analyst, application deadline after 20 people, 2 openings, $90k-$120k, remote").openings)
      .toBe(2);
  });

  test("a stated people opening count still reads, even after a referral clause", () => {
    expect(parsePosting("We're hiring a data analyst, referrals welcome, hiring 3 people, $90k-$120k, remote").openings).toBe(3);
    expect(parsePosting("We're hiring a data analyst, we need 3 people, $90k-$120k, remote").openings).toBe(3);
  });
});
