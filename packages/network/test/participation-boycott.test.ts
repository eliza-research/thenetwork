import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand boycott suggestions", () => {
  test("boycott reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("boycott dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("boycott work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("boycott without a category opens nothing", () => {
    expect(participationCommand("boycott my photos")).toBeUndefined();
    expect(participationCommand("boycott sam")).toBeUndefined();
  });
});
