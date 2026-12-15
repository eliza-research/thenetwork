import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand ignore suggestions", () => {
  test("ignore reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("ignore dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("ignore work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("ignore without a category opens nothing", () => {
    expect(participationCommand("ignore my photos")).toBeUndefined();
    expect(participationCommand("ignore sam")).toBeUndefined();
  });
});
