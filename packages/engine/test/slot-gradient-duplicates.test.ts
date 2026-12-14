import { describe, expect, test } from "vitest";
import type { SlopProfile, Slot } from "../src/packs/dating/profile.ts";
import { slotGradientPermille } from "../src/packs/dating/score.ts";

const profile = (free: Slot[]) => ({ free }) as unknown as SlopProfile;

describe("slot gradient", () => {
  test("a repeated shared slot is still one shared slot", () => {
    expect(slotGradientPermille(profile(["thu_eve", "thu_eve", "fri_eve"]), profile(["thu_eve", "sun_day"]))).toBe(960);
    expect(slotGradientPermille(profile(["thu_eve", "fri_eve"]), profile(["thu_eve", "thu_eve", "sun_day"]))).toBe(960);
  });

  test("two distinct shared slots and no shared slot keep the full scale", () => {
    expect(slotGradientPermille(profile(["thu_eve", "fri_eve"]), profile(["thu_eve", "fri_eve"]))).toBe(1000);
    expect(slotGradientPermille(profile(["thu_eve", "fri_eve"]), profile(["sun_day", "mon_eve"]))).toBe(1000);
    expect(slotGradientPermille(profile([]), profile(["thu_eve"]))).toBe(1000);
  });
});
