import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand throttle off suggestions", () => {
  test("throttle off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("throttle off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("throttle off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("throttle off without a category opens nothing", () => {
    expect(participationCommand("throttle off my photos")).toBeUndefined();
    expect(participationCommand("throttle off sam")).toBeUndefined();
  });
});
