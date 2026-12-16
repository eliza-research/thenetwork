import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand fight suggestions", () => {
  test("fight reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("fight dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("fight work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("fight without a category opens nothing", () => {
    expect(participationCommand("fight my photos")).toBeUndefined();
    expect(participationCommand("fight sam")).toBeUndefined();
  });
});
