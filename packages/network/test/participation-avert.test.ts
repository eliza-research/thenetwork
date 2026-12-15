import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand avert suggestions", () => {
  test("avert reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("avert dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("avert work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("avert without a category opens nothing", () => {
    expect(participationCommand("avert my photos")).toBeUndefined();
    expect(participationCommand("avert sam")).toBeUndefined();
  });
});
