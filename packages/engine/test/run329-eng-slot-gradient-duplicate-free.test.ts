import { describe, expect, test } from "vitest";
import { slotGradientPermille } from "../src/packs/dating/score.ts";

describe("eng-slot-gradient-duplicate-free", () => {
  test("eng-slot-gradient-duplicate-free", () => {
    expect(slotGradientPermille({ free: ["mon_eve", "mon_eve"] } as never, { free: ["mon_eve", "sat_day"] } as never)).toBe(960);
    expect(slotGradientPermille({ free: ["mon_eve", "tue_eve"] } as never, { free: ["mon_eve", "tue_eve"] } as never)).not.toBe(960); expect(slotGradientPermille({ free: ["mon_eve", "mon_eve"] } as never, { free: ["mon_eve"] } as never)).not.toBe(960); expect(slotGradientPermille({ free: ["mon_eve"] } as never, { free: ["mon_eve", "mon_eve"] } as never)).not.toBe(960);
  });
});
