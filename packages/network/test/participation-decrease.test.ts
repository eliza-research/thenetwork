import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand decrease suggestions", () => {
  test("decrease reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("decrease dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("decrease work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("decrease without a category opens nothing", () => {
    expect(participationCommand("decrease my photos")).toBeUndefined();
    expect(participationCommand("decrease sam")).toBeUndefined();
  });
});
