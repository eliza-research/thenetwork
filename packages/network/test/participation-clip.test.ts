import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand clip suggestions", () => {
  test("clip reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("clip dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("clip work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("clip without a category opens nothing", () => {
    expect(participationCommand("clip my photos")).toBeUndefined();
    expect(participationCommand("clip sam")).toBeUndefined();
  });
});
