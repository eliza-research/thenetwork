import { describe, expect, test } from "vitest";
import { enrollmentApps } from "../src/looking-for.ts";

describe("mostly/mainly re-affirms a lane after a refusal", () => {
  test("a mostly/mainly clause is wanted, not swept into the earlier refusal", () => {
    expect(enrollmentApps("no work, mostly friends")).toEqual(["friendship"]);
    expect(enrollmentApps("no work, mainly friends")).toEqual(["friendship"]);
    expect(enrollmentApps("no dating, mostly friends and work")).toEqual(["friendship", "career"]);
  });

  test("bare clauses after a refusal stay refused, and mostly alone still enrolls", () => {
    expect(enrollmentApps("no work, friends, dating")).toEqual([]);
    expect(enrollmentApps("mostly friends")).toEqual(["friendship"]);
    expect(enrollmentApps("everything, mostly friends")).toEqual(["friendship", "love", "career"]);
  });
});
