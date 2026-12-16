import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand gag suggestions", () => {
  test("gag reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("gag dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("gag work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("gag without a category opens nothing", () => {
    expect(participationCommand("gag my photos")).toBeUndefined();
    expect(participationCommand("gag sam")).toBeUndefined();
  });
});
