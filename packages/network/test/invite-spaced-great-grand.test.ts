import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("directInviteVouch spaced great-grand forms", () => {
  test.each(["great grandmother", "great grandfather", "great grandma", "great grandpa"])(
    "reads a spaced %s as a family vouch, like great aunt/uncle",
    relation => {
      expect(directInviteVouch("Invite my " + relation + " Ana"))
        .toEqual({ firstName: "Ana", relationship: "family" });
    },
  );

  test("the hyphenated form still reads the same way", () => {
    expect(directInviteVouch("Invite my great-grandmother Ana"))
      .toEqual({ firstName: "Ana", relationship: "family" });
  });

  test("a spaced great-grand mention with no request or no name is not a vouch", () => {
    expect(directInviteVouch("My great grandmother Ana is great")).toBeUndefined();
    expect(directInviteVouch("Invite my great grandmother")).toBeUndefined();
  });
});
