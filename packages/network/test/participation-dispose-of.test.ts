import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand dispose of suggestions", () => {
  test("dispose of reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("dispose of dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("dispose of work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("dispose of without a category opens nothing", () => {
    expect(participationCommand("dispose of my photos")).toBeUndefined();
    expect(participationCommand("dispose of sam")).toBeUndefined();
  });
});
