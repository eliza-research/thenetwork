import { describe, expect, test } from "vitest";
import { MissionsEngine } from "../src/missions.ts";

const create = (over: Record<string, unknown>) =>
  new MissionsEngine().createCampaign({ title: "Visit a partner venue", city: "nyc", ...over } as never);

describe("mission FTC sentiment spellings", () => {
  test("sentiment conditions in the title or rules are refused", () => {
    for (const over of [
      { title: "Earn cash for a five-star review" },
      { rulesText: "5 stars only, please." },
      { rulesText: "Positive reviews only." },
      { rulesText: "No negative review will be paid." },
      { rulesText: "Favourable sentiment required." },
      { rulesText: "Leave a positive review to earn." },
    ]) {
      const out = create(over);
      expect(out.ok).toBe(false);
      if (!out.ok) expect(out.code).toBe("FTC_PART_465");
    }
  });

  test("an honest-review campaign still opens", () => {
    expect(create({ rulesText: "Leave an honest review, positive or negative." }).ok).toBe(true);
    expect(create({}).ok).toBe(true);
  });
});
