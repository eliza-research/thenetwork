import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand decline suggestions", () => {
  test("decline reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("decline dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("decline work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("decline without a category opens nothing", () => {
    expect(participationCommand("decline my photos")).toBeUndefined();
    expect(participationCommand("decline sam")).toBeUndefined();
  });
});
