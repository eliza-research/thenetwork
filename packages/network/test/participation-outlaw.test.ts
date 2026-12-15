import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand outlaw suggestions", () => {
  test("outlaw reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("outlaw dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("outlaw work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("outlaw without a category opens nothing", () => {
    expect(participationCommand("outlaw my photos")).toBeUndefined();
    expect(participationCommand("outlaw sam")).toBeUndefined();
  });
});
