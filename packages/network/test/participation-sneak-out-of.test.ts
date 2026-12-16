import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand sneak out of suggestions", () => {
  test("sneak out of reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("sneak out of dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("sneak out of work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("sneak out of without a category opens nothing", () => {
    expect(participationCommand("sneak out of my photos")).toBeUndefined();
    expect(participationCommand("sneak out of sam")).toBeUndefined();
  });
});
