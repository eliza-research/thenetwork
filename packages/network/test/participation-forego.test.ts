import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand forego suggestions", () => {
  test("forego reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("forego dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("forego work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("forego without a category opens nothing", () => {
    expect(participationCommand("forego my photos")).toBeUndefined();
    expect(participationCommand("forego sam")).toBeUndefined();
  });
});
