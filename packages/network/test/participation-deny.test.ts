import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand deny suggestions", () => {
  test("deny reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("deny dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("deny work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("deny without a category opens nothing", () => {
    expect(participationCommand("deny my photos")).toBeUndefined();
    expect(participationCommand("deny sam")).toBeUndefined();
  });
});
