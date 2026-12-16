import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand cold-shoulder suggestions", () => {
  test("cold-shoulder reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("cold-shoulder dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("cold-shoulder work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("cold-shoulder without a category opens nothing", () => {
    expect(participationCommand("cold-shoulder my photos")).toBeUndefined();
    expect(participationCommand("cold-shoulder sam")).toBeUndefined();
  });
});
