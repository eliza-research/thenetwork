import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand contain suggestions", () => {
  test("contain reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("contain dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("contain work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("contain without a category opens nothing", () => {
    expect(participationCommand("contain my photos")).toBeUndefined();
    expect(participationCommand("contain sam")).toBeUndefined();
  });
});
