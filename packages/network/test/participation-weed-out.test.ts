import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand weed out suggestions", () => {
  test("weed out reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("weed out dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("weed out work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("weed out without a category opens nothing", () => {
    expect(participationCommand("weed out my photos")).toBeUndefined();
    expect(participationCommand("weed out sam")).toBeUndefined();
  });
});
