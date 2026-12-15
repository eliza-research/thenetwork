import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand pause suggestions", () => {
  test("pause reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("pause dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("pause work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("pause without a category opens nothing", () => {
    expect(participationCommand("pause my photos")).toBeUndefined();
    expect(participationCommand("pause sam")).toBeUndefined();
  });
});
