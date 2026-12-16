import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand sidestep suggestions", () => {
  test("sidestep reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("sidestep dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("sidestep work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("sidestep without a category opens nothing", () => {
    expect(participationCommand("sidestep my photos")).toBeUndefined();
    expect(participationCommand("sidestep sam")).toBeUndefined();
  });
});
