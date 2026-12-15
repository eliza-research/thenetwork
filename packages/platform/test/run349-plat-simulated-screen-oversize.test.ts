import { describe, expect, test } from "vitest";
import { simulatedPhotoScreen } from "../src/photo-screen.ts";
import { ratingMaxBytes } from "../../core/src/generated/photoPolicy.ts";

describe("plat-simulated-screen-oversize", () => {
  test("plat-simulated-screen-oversize", async () => {
    let calls = 0;
    const screen = simulatedPhotoScreen(() => { calls++; return { kind: "answered", riskPerMille: 0 }; });
    expect(await screen.screen({ bytes: new Uint8Array(ratingMaxBytes + 1), contentType: "image/jpeg" }, "slop" as never)).toEqual({ kind: "unusable" });
    expect(calls).toBe(0);
    expect(await screen.screen({ bytes: new Uint8Array(4), contentType: "image/jpeg" }, "slop" as never)).toEqual({ kind: "answered", riskPerMille: 0 });
  });
});
