import { describe, expect, test } from "vitest";
import { cleanExternalSnippet } from "../src/external-recs/types.ts";

describe("external snippet script/style bodies", () => {
  test("script and style bodies do not leak into the snippet", () => {
    expect(
      cleanExternalSnippet(
        "<style>.card { color: red; }</style><p>Gallery night</p><script>track('view')</script>",
        260,
      ),
    ).toBe("Gallery night");
    expect(
      cleanExternalSnippet(
        '<SCRIPT type="text/javascript">var secret = 1;</SCRIPT><p>Book club</p>',
        260,
      ),
    ).toBe("Book club");
  });

  test("an HTML comment does not leak, even when it contains a >", () => {
    expect(cleanExternalSnippet("<!-- doors > gates --><p>Gallery night</p>", 260)).toBe(
      "Gallery night",
    );
  });

  test("encoded script markup is dropped like encoded tags already were", () => {
    expect(
      cleanExternalSnippet("&lt;script&gt;track()&lt;/script&gt;<p>Hi</p>", 260),
    ).toBe("Hi");
  });

  test("ordinary markup and the word script are unchanged", () => {
    expect(cleanExternalSnippet("<p>Build &amp; ship</p>", 260)).toBe("Build & ship");
    expect(cleanExternalSnippet("Read the script aloud", 260)).toBe("Read the script aloud");
  });
});
