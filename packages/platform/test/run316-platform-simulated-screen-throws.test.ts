import { describe, expect, test } from "vitest";
import { simulatedPhotoScreen } from "../src/photo-screen.ts";

describe("platform-simulated-screen-throws", () => {
  test("platform-simulated-screen-throws", () => {
    const screen = simulatedPhotoScreen(() => { throw new Error("boom"); });
    await expect(screen.screen({ bytes: new Uint8Array([1]), contentType: "image/jpeg" }, "slop")).resolves.toEqual({ kind: "unanswered" });
  });
});
