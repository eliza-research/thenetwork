import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand reduce suggestions", () => {
  test("reduce reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("reduce dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("reduce work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("reduce without a category opens nothing", () => {
    expect(participationCommand("reduce my photos")).toBeUndefined();
    expect(participationCommand("reduce sam")).toBeUndefined();
  });
});
