import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand stifle suggestions", () => {
  test("stifle reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("stifle dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("stifle work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("stifle without a category opens nothing", () => {
    expect(participationCommand("stifle my photos")).toBeUndefined();
    expect(participationCommand("stifle sam")).toBeUndefined();
  });
});
