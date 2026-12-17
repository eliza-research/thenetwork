import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand becloud off suggestions", () => {
  test("becloud off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("becloud off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("becloud off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("becloud off without a category opens nothing", () => {
    expect(participationCommand("becloud off my photos")).toBeUndefined();
    expect(participationCommand("becloud off sam")).toBeUndefined();
  });
});
