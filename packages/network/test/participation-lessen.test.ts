import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand lessen suggestions", () => {
  test("lessen reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("lessen dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("lessen work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("lessen without a category opens nothing", () => {
    expect(participationCommand("lessen my photos")).toBeUndefined();
    expect(participationCommand("lessen sam")).toBeUndefined();
  });
});
