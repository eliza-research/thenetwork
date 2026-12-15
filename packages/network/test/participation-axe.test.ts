import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand axe suggestions", () => {
  test("axe reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("axe dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("axe work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("axe without a category opens nothing", () => {
    expect(participationCommand("axe my photos")).toBeUndefined();
    expect(participationCommand("axe sam")).toBeUndefined();
  });
});
