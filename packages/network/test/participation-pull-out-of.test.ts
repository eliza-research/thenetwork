import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand pull out of suggestions", () => {
  test("pull out of reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("pull out of dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("pull out of work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("pull out of without a category opens nothing", () => {
    expect(participationCommand("pull out of my photos")).toBeUndefined();
    expect(participationCommand("pull out of sam")).toBeUndefined();
  });
});
