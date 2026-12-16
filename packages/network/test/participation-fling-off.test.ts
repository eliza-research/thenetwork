import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand fling off suggestions", () => {
  test("fling off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("fling off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("fling off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("fling off without a category opens nothing", () => {
    expect(participationCommand("fling off my photos")).toBeUndefined();
    expect(participationCommand("fling off sam")).toBeUndefined();
  });
});
