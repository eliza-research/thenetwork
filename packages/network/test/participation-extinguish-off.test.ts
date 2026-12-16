import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand extinguish off suggestions", () => {
  test("extinguish off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("extinguish off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("extinguish off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("extinguish off without a category opens nothing", () => {
    expect(participationCommand("extinguish off my photos")).toBeUndefined();
    expect(participationCommand("extinguish off sam")).toBeUndefined();
  });
});
