import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand taper suggestions", () => {
  test("taper reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("taper dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("taper work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("taper without a category opens nothing", () => {
    expect(participationCommand("taper my photos")).toBeUndefined();
    expect(participationCommand("taper sam")).toBeUndefined();
  });
});
