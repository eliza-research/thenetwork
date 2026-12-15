import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand unsubscribe from suggestions", () => {
  test("unsubscribe from reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unsubscribe from dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unsubscribe from work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("unsubscribe from without a category opens nothing", () => {
    expect(participationCommand("unsubscribe from my photos")).toBeUndefined();
    expect(participationCommand("unsubscribe from sam")).toBeUndefined();
  });
});
