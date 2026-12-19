import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { Link } from "../src/components/Link.tsx";

describe("Link", () => {
  test("a whitespace-only name shows nothing", () => {
    expect(renderToStaticMarkup(<Link href="/terms">   </Link>)).toBe("");
  });

  test("a real name still links", () => {
    expect(renderToStaticMarkup(<Link href="/terms">Terms</Link>)).toContain("Terms");
    expect(renderToStaticMarkup(<Link href="/terms" aria-label="Terms" />)).toContain("<a");
  });
});
