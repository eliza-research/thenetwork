import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand scale back suggestions", () => {
  test("scale back reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("scale back dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("scale back work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("scale back without a category opens nothing", () => {
    expect(participationCommand("scale back my photos")).toBeUndefined();
    expect(participationCommand("scale back sam")).toBeUndefined();
  });
});
