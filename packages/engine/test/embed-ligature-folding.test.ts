import { describe, expect, test } from "vitest";
import { localEmbed, tokenize } from "../src/embed.ts";

describe("embed token ligature folding", () => {
  test("letters that do not decompose fold like their ASCII spelling", () => {
    expect(tokenize("Straße")).toEqual(tokenize("strasse"));
    expect(tokenize("Æsop")).toEqual(tokenize("aesop"));
    expect(tokenize("smørrebrød")).toEqual(tokenize("smorrebrod"));
    expect(tokenize("Łódź")).toEqual(tokenize("lodz"));
    expect(localEmbed("Straße")).toEqual(localEmbed("strasse"));
  });

  test("controls: accented and plain text are unchanged", () => {
    expect(tokenize("café")).toEqual(tokenize("cafe"));
    expect(tokenize("running club")).toEqual(["running", "club"]);
  });
});
