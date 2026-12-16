import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand muffle off suggestions", () => {
  test("muffle off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("muffle off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("muffle off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("muffle off without a category opens nothing", () => {
    expect(participationCommand("muffle off my photos")).toBeUndefined();
    expect(participationCommand("muffle off sam")).toBeUndefined();
  });
});
