import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand object to suggestions", () => {
  test("object to reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("object to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("object to work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("object to without a category opens nothing", () => {
    expect(participationCommand("object to my photos")).toBeUndefined();
    expect(participationCommand("object to sam")).toBeUndefined();
  });
});
