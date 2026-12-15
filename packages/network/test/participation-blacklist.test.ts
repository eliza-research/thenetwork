import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand blacklist suggestions", () => {
  test("blacklist reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("blacklist dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("blacklist work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("blacklist without a category opens nothing", () => {
    expect(participationCommand("blacklist my photos")).toBeUndefined();
    expect(participationCommand("blacklist sam")).toBeUndefined();
  });
});
