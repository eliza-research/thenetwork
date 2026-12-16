import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand dodge suggestions", () => {
  test("dodge reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("dodge dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("dodge work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("dodge without a category opens nothing", () => {
    expect(participationCommand("dodge my photos")).toBeUndefined();
    expect(participationCommand("dodge sam")).toBeUndefined();
  });
});
