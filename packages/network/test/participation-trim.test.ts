import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand trim suggestions", () => {
  test("trim reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("trim dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("trim work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("trim without a category opens nothing", () => {
    expect(participationCommand("trim my photos")).toBeUndefined();
    expect(participationCommand("trim sam")).toBeUndefined();
  });
});
