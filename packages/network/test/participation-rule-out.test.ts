import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand rule out suggestions", () => {
  test("rule out reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("rule out dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("rule out work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("rule out without a category opens nothing", () => {
    expect(participationCommand("rule out my photos")).toBeUndefined();
    expect(participationCommand("rule out sam")).toBeUndefined();
  });
});
