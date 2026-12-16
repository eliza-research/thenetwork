import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand dampen off suggestions", () => {
  test("dampen off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("dampen off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("dampen off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("dampen off without a category opens nothing", () => {
    expect(participationCommand("dampen off my photos")).toBeUndefined();
    expect(participationCommand("dampen off sam")).toBeUndefined();
  });
});
