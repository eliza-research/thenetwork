import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand blackball suggestions", () => {
  test("blackball reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("blackball dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("blackball work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("blackball without a category opens nothing", () => {
    expect(participationCommand("blackball my photos")).toBeUndefined();
    expect(participationCommand("blackball sam")).toBeUndefined();
  });
});
