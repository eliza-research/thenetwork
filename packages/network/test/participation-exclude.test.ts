import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand exclude suggestions", () => {
  test("exclude reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("exclude dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("exclude work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("exclude without a category opens nothing", () => {
    expect(participationCommand("exclude my photos")).toBeUndefined();
    expect(participationCommand("exclude sam")).toBeUndefined();
  });
});
