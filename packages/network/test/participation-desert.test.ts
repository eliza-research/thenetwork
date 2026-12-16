import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand desert suggestions", () => {
  test("desert reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("desert dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("desert work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("desert without a category opens nothing", () => {
    expect(participationCommand("desert my photos")).toBeUndefined();
    expect(participationCommand("desert sam")).toBeUndefined();
  });
});
