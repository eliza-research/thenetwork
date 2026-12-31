import { describe, expect, test } from "vitest";
import { objectivesFor } from "../src/packs/network/taxonomy.ts";
import {
  allDesireById,
  COMPLEMENTARY_ROLE_PAIRS,
  skillDefByTag,
} from "../src/packs/network/vocabulary.ts";

// The language_tandem objective pattern recognizes "practice Korean /
// Portuguese / German", so those languages must also exist as native-speaker
// skills the objective/desire can seek and pair reciprocally. Previously the
// needs lists stopped at Japanese, so e.g. a Korean learner could only be
// matched with Spanish/English/Mandarin/French/Japanese natives.
describe("language_tandem native skills cover every recognized practice language", () => {
  test.each([
    ["practice Korean", "korean_native"],
    ["practice Portuguese", "portuguese_native"],
    ["practice German", "german_native"],
  ])("%j seeks %s", (text, nativeTag) => {
    const [objective] = objectivesFor(text);
    expect(objective?.id).toBe("language_tandem");
    expect(objective?.needs).toContain(nativeTag);
    expect(allDesireById.get("language_tandem")?.needsSkills).toContain(nativeTag);
    expect(skillDefByTag.get(nativeTag)?.teaches).toBe("language_exchange");
    expect(
      COMPLEMENTARY_ROLE_PAIRS.some(
        (p) => p.domain === "language" && p.roleA === nativeTag && p.roleB === "english_native",
      ),
    ).toBe(true);
  });

  test("every language_tandem need is a defined skill", () => {
    const [objective] = objectivesFor("language exchange partner");
    for (const need of objective?.needs ?? []) {
      expect(skillDefByTag.has(need), need).toBe(true);
    }
  });
});
