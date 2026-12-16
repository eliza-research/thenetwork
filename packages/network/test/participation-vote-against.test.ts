import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand vote against suggestions", () => {
  test("vote against reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("vote against dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("vote against work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("vote against without a category opens nothing", () => {
    expect(participationCommand("vote against my photos")).toBeUndefined();
    expect(participationCommand("vote against sam")).toBeUndefined();
  });
});
