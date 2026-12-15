import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand hinder suggestions", () => {
  test("hinder reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("hinder dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("hinder work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("hinder without a category opens nothing", () => {
    expect(participationCommand("hinder my photos")).toBeUndefined();
    expect(participationCommand("hinder sam")).toBeUndefined();
  });
});
