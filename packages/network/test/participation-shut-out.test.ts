import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand shut out suggestions", () => {
  test("shut out reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("shut out dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("shut out work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("shut out without a category opens nothing", () => {
    expect(participationCommand("shut out my photos")).toBeUndefined();
    expect(participationCommand("shut out sam")).toBeUndefined();
  });
});
