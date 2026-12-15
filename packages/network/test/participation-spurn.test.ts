import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand spurn suggestions", () => {
  test("spurn reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("spurn dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("spurn work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("spurn without a category opens nothing", () => {
    expect(participationCommand("spurn my photos")).toBeUndefined();
    expect(participationCommand("spurn sam")).toBeUndefined();
  });
});
