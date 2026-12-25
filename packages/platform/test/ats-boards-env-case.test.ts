import { describe, expect, test } from "vitest";
import { PublicAtsJobsProvider } from "../src/external-recs/career.ts";

const configured = (boards: string) =>
  new PublicAtsJobsProvider().isConfigured({ EXTERNAL_ATS_BOARDS: boards, EXTERNAL_ATS_DISABLE_CURATED: "1" });

describe("PublicAtsJobsProvider board list from the environment", () => {
  test("a capitalised system name still names its board", () => {
    expect(configured("Greenhouse:acme")).toBe(true);
    expect(configured("LEVER:acme, Ashby:globex")).toBe(true);
  });

  test("lowercase boards read as before and unknown systems stay out", () => {
    expect(configured("greenhouse:acme")).toBe(true);
    expect(configured("workday:acme")).toBe(false);
    expect(configured("greenhouse:")).toBe(false);
  });
});
