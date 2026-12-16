import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand tame suggestions", () => {
  test("tame reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("tame dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("tame work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("tame without a category opens nothing", () => {
    expect(participationCommand("tame my photos")).toBeUndefined();
    expect(participationCommand("tame sam")).toBeUndefined();
  });
});
