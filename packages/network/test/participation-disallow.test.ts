import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand disallow suggestions", () => {
  test("disallow reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("disallow dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("disallow work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("disallow without a category opens nothing", () => {
    expect(participationCommand("disallow my photos")).toBeUndefined();
    expect(participationCommand("disallow sam")).toBeUndefined();
  });
});
