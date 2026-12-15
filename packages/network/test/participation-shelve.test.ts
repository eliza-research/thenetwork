import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand shelve suggestions", () => {
  test("shelve reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("shelve dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("shelve work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("shelve without a category opens nothing", () => {
    expect(participationCommand("shelve my photos")).toBeUndefined();
    expect(participationCommand("shelve sam")).toBeUndefined();
  });
});
