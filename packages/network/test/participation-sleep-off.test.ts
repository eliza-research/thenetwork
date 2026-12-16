import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand sleep off suggestions", () => {
  test("sleep off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("sleep off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("sleep off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("sleep off without a category opens nothing", () => {
    expect(participationCommand("sleep off my photos")).toBeUndefined();
    expect(participationCommand("sleep off sam")).toBeUndefined();
  });
});
