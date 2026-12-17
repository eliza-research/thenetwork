import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand sew off suggestions", () => {
  test("sew off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("sew off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("sew off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("sew off without a category opens nothing", () => {
    expect(participationCommand("sew off my photos")).toBeUndefined();
    expect(participationCommand("sew off sam")).toBeUndefined();
  });
});
