import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand slip out of suggestions", () => {
  test("slip out of reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("slip out of dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("slip out of work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("slip out of without a category opens nothing", () => {
    expect(participationCommand("slip out of my photos")).toBeUndefined();
    expect(participationCommand("slip out of sam")).toBeUndefined();
  });
});
