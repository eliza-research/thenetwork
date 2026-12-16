import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand abhor suggestions", () => {
  test("abhor reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("abhor dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("abhor work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("abhor without a category opens nothing", () => {
    expect(participationCommand("abhor my photos")).toBeUndefined();
    expect(participationCommand("abhor sam")).toBeUndefined();
  });
});
