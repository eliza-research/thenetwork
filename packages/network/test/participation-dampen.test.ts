import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand dampen suggestions", () => {
  test("dampen reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("dampen dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("dampen work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("dampen without a category opens nothing", () => {
    expect(participationCommand("dampen my photos")).toBeUndefined();
    expect(participationCommand("dampen sam")).toBeUndefined();
  });
});
