import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand suspend suggestions", () => {
  test("suspend reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("suspend dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("suspend work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("suspend without a category opens nothing", () => {
    expect(participationCommand("suspend my photos")).toBeUndefined();
    expect(participationCommand("suspend sam")).toBeUndefined();
  });
});
