import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand chill suggestions", () => {
  test("chill reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("chill dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("chill work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("chill without a category opens nothing", () => {
    expect(participationCommand("chill my photos")).toBeUndefined();
    expect(participationCommand("chill sam")).toBeUndefined();
  });
});
