import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand back out of suggestions", () => {
  test("back out of reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("back out of dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("back out of work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("back out of without a category opens nothing", () => {
    expect(participationCommand("back out of my photos")).toBeUndefined();
    expect(participationCommand("back out of sam")).toBeUndefined();
  });
});
