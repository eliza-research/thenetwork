import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand circumvent suggestions", () => {
  test("circumvent reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("circumvent dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("circumvent work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("circumvent without a category opens nothing", () => {
    expect(participationCommand("circumvent my photos")).toBeUndefined();
    expect(participationCommand("circumvent sam")).toBeUndefined();
  });
});
