import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand obstruct suggestions", () => {
  test("obstruct reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("obstruct dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("obstruct work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("obstruct without a category opens nothing", () => {
    expect(participationCommand("obstruct my photos")).toBeUndefined();
    expect(participationCommand("obstruct sam")).toBeUndefined();
  });
});
