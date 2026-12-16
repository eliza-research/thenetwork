import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand slash suggestions", () => {
  test("slash reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("slash dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("slash work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("slash without a category opens nothing", () => {
    expect(participationCommand("slash my photos")).toBeUndefined();
    expect(participationCommand("slash sam")).toBeUndefined();
  });
});
