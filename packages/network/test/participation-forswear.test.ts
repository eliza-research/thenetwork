import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand forswear suggestions", () => {
  test("forswear reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("forswear dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("forswear work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("forswear without a category opens nothing", () => {
    expect(participationCommand("forswear my photos")).toBeUndefined();
    expect(participationCommand("forswear sam")).toBeUndefined();
  });
});
