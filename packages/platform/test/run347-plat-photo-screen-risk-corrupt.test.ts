import { describe, expect, test } from "vitest";
import { simulatedPhotoScreen } from "../src/photo-screen.ts";

describe("plat-photo-screen-risk-corrupt", () => {
  test("plat-photo-screen-risk-corrupt", async () => {
    const bad = simulatedPhotoScreen(() => ({ kind: "answered", riskPerMille: Number.NaN }));
    await expect(bad.screen({} as never, "slop" as never)).resolves.toEqual({ kind: "unanswered" });
    const over = simulatedPhotoScreen(() => ({ kind: "answered", riskPerMille: 1001 }));
    await expect(over.screen({} as never, "slop" as never)).resolves.toEqual({ kind: "unanswered" });
    const ok = simulatedPhotoScreen(() => ({ kind: "answered", riskPerMille: 250 }));
    await expect(ok.screen({} as never, "slop" as never)).resolves.toEqual({ kind: "answered", riskPerMille: 250 });
    const nul = simulatedPhotoScreen((() => null) as never);
    await expect(nul.screen({} as never, "slop" as never)).resolves.toEqual({ kind: "unanswered" });
    const undef = simulatedPhotoScreen((() => undefined) as never);
    await expect(undef.screen({} as never, "slop" as never)).resolves.toEqual({ kind: "unanswered" });
  });
});
