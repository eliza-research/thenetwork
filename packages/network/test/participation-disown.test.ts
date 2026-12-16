import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand disown suggestions", () => {
  test("disown reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("disown dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("disown work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("disown without a category opens nothing", () => {
    expect(participationCommand("disown my photos")).toBeUndefined();
    expect(participationCommand("disown sam")).toBeUndefined();
  });
});
