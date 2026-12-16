import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand go against suggestions", () => {
  test("go against reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("go against dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("go against work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("go against without a category opens nothing", () => {
    expect(participationCommand("go against my photos")).toBeUndefined();
    expect(participationCommand("go against sam")).toBeUndefined();
  });
});
