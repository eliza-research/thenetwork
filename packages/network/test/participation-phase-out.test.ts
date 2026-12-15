import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand phase out suggestions", () => {
  test("phase out reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("phase out dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("phase out work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("phase out without a category opens nothing", () => {
    expect(participationCommand("phase out my photos")).toBeUndefined();
    expect(participationCommand("phase out sam")).toBeUndefined();
  });
});
