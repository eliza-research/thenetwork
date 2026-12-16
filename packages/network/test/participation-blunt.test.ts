import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand blunt suggestions", () => {
  test("blunt reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("blunt dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("blunt work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("blunt without a category opens nothing", () => {
    expect(participationCommand("blunt my photos")).toBeUndefined();
    expect(participationCommand("blunt sam")).toBeUndefined();
  });
});
