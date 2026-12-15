import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand leave suggestions", () => {
  test("leave reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("leave dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("leave work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("leave without a category opens nothing", () => {
    expect(participationCommand("leave my photos")).toBeUndefined();
    expect(participationCommand("leave sam")).toBeUndefined();
  });
});
