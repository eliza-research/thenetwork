import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand abjure suggestions", () => {
  test("abjure reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("abjure dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("abjure work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("abjure without a category opens nothing", () => {
    expect(participationCommand("abjure my photos")).toBeUndefined();
    expect(participationCommand("abjure sam")).toBeUndefined();
  });
});
