import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand resist suggestions", () => {
  test("resist reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("resist dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("resist work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("resist without a category opens nothing", () => {
    expect(participationCommand("resist my photos")).toBeUndefined();
    expect(participationCommand("resist sam")).toBeUndefined();
  });
});
