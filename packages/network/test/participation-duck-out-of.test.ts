import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand duck out of suggestions", () => {
  test("duck out of reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("duck out of dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("duck out of work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("duck out of without a category opens nothing", () => {
    expect(participationCommand("duck out of my photos")).toBeUndefined();
    expect(participationCommand("duck out of sam")).toBeUndefined();
  });
});
