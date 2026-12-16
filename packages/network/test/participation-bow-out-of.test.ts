import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand bow out of suggestions", () => {
  test("bow out of reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("bow out of dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("bow out of work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("bow out of without a category opens nothing", () => {
    expect(participationCommand("bow out of my photos")).toBeUndefined();
    expect(participationCommand("bow out of sam")).toBeUndefined();
  });
});
