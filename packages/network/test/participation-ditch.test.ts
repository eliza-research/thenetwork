import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand ditch suggestions", () => {
  test("ditch reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("ditch dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("ditch work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("ditch without a category opens nothing", () => {
    expect(participationCommand("ditch my photos")).toBeUndefined();
    expect(participationCommand("ditch sam")).toBeUndefined();
  });
});
