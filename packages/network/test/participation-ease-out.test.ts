import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand ease out suggestions", () => {
  test("ease out reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("ease out dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("ease out work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("ease out without a category opens nothing", () => {
    expect(participationCommand("ease out my photos")).toBeUndefined();
    expect(participationCommand("ease out sam")).toBeUndefined();
  });
});
