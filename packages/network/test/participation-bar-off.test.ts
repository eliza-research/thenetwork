import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand bar off suggestions", () => {
  test("bar off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("bar off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("bar off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("bar off without a category opens nothing", () => {
    expect(participationCommand("bar off my photos")).toBeUndefined();
    expect(participationCommand("bar off sam")).toBeUndefined();
  });
});
