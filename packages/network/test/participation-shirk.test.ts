import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand shirk suggestions", () => {
  test("shirk reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("shirk dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("shirk work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("shirk without a category opens nothing", () => {
    expect(participationCommand("shirk my photos")).toBeUndefined();
    expect(participationCommand("shirk sam")).toBeUndefined();
  });
});
