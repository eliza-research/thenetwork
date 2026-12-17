import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand rivet off suggestions", () => {
  test("rivet off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("rivet off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("rivet off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("rivet off without a category opens nothing", () => {
    expect(participationCommand("rivet off my photos")).toBeUndefined();
    expect(participationCommand("rivet off sam")).toBeUndefined();
  });
});
