import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand lower suggestions", () => {
  test("lower reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("lower dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("lower work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("lower without a category opens nothing", () => {
    expect(participationCommand("lower my photos")).toBeUndefined();
    expect(participationCommand("lower sam")).toBeUndefined();
  });
});
