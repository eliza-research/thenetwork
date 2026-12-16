import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand renounce suggestions", () => {
  test("renounce reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("renounce dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("renounce work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("renounce without a category opens nothing", () => {
    expect(participationCommand("renounce my photos")).toBeUndefined();
    expect(participationCommand("renounce sam")).toBeUndefined();
  });
});
