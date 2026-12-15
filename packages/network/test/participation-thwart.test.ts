import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand thwart suggestions", () => {
  test("thwart reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("thwart dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("thwart work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("thwart without a category opens nothing", () => {
    expect(participationCommand("thwart my photos")).toBeUndefined();
    expect(participationCommand("thwart sam")).toBeUndefined();
  });
});
