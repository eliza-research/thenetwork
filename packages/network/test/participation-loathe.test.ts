import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand loathe suggestions", () => {
  test("loathe reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("loathe dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("loathe work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("loathe without a category opens nothing", () => {
    expect(participationCommand("loathe my photos")).toBeUndefined();
    expect(participationCommand("loathe sam")).toBeUndefined();
  });
});
