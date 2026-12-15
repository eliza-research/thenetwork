import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand shun suggestions", () => {
  test("shun reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("shun dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("shun work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("shun without a category opens nothing", () => {
    expect(participationCommand("shun my photos")).toBeUndefined();
    expect(participationCommand("shun sam")).toBeUndefined();
  });
});
