import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand drop suggestions", () => {
  test("drop reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("drop dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("drop work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("drop without a category opens nothing", () => {
    expect(participationCommand("drop my photos")).toBeUndefined();
    expect(participationCommand("drop sam")).toBeUndefined();
  });
});
