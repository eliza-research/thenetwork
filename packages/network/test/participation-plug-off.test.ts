import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand plug off suggestions", () => {
  test("plug off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("plug off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("plug off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("plug off without a category opens nothing", () => {
    expect(participationCommand("plug off my photos")).toBeUndefined();
    expect(participationCommand("plug off sam")).toBeUndefined();
  });
});
