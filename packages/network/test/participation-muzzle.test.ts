import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand muzzle suggestions", () => {
  test("muzzle reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("muzzle dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("muzzle work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("muzzle without a category opens nothing", () => {
    expect(participationCommand("muzzle my photos")).toBeUndefined();
    expect(participationCommand("muzzle sam")).toBeUndefined();
  });
});
