import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand opt out of suggestions", () => {
  test("opt out of reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("opt out of dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("opt out of work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("opt out of without a category opens nothing", () => {
    expect(participationCommand("opt out of my photos")).toBeUndefined();
    expect(participationCommand("opt out of sam")).toBeUndefined();
  });
});
