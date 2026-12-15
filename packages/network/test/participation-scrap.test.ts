import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand scrap suggestions", () => {
  test("scrap reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("scrap dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("scrap work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("scrap without a category opens nothing", () => {
    expect(participationCommand("scrap my photos")).toBeUndefined();
    expect(participationCommand("scrap sam")).toBeUndefined();
  });
});
