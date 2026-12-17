import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand scrape off suggestions", () => {
  test("scrape off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("scrape off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("scrape off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("scrape off without a category opens nothing", () => {
    expect(participationCommand("scrape off my photos")).toBeUndefined();
    expect(participationCommand("scrape off sam")).toBeUndefined();
  });
});
