import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand evade suggestions", () => {
  test("evade reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("evade dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("evade work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("evade without a category opens nothing", () => {
    expect(participationCommand("evade my photos")).toBeUndefined();
    expect(participationCommand("evade sam")).toBeUndefined();
  });
});
