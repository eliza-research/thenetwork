import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand tighten suggestions", () => {
  test("tighten reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("tighten dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("tighten work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("tighten without a category opens nothing", () => {
    expect(participationCommand("tighten my photos")).toBeUndefined();
    expect(participationCommand("tighten sam")).toBeUndefined();
  });
});
