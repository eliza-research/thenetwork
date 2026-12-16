import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand disapprove of suggestions", () => {
  test("disapprove of reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("disapprove of dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("disapprove of work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("disapprove of without a category opens nothing", () => {
    expect(participationCommand("disapprove of my photos")).toBeUndefined();
    expect(participationCommand("disapprove of sam")).toBeUndefined();
  });
});
