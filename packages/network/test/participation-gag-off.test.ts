import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand gag off suggestions", () => {
  test("gag off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("gag off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("gag off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("gag off without a category opens nothing", () => {
    expect(participationCommand("gag off my photos")).toBeUndefined();
    expect(participationCommand("gag off sam")).toBeUndefined();
  });
});
