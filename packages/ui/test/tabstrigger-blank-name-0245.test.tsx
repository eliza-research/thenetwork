import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { Tabs, TabsList, TabsTrigger } from "../src/components/Tabs.tsx";

describe("TabsTrigger", () => {
  test("a whitespace-only name shows no unnamed tab", () => {
    const html = renderToStaticMarkup(
      <Tabs defaultValue="feed">
        <TabsList aria-label="Views">
          <TabsTrigger value="review">   </TabsTrigger>
          <TabsTrigger value="feed">Feed</TabsTrigger>
        </TabsList>
      </Tabs>,
    );
    expect(html.match(/role="tab"/g)).toHaveLength(1);
    expect(html).toContain("Feed");
  });

  test("a real name still shows its tab", () => {
    const html = renderToStaticMarkup(
      <Tabs defaultValue="review">
        <TabsList aria-label="Views">
          <TabsTrigger value="review">Review</TabsTrigger>
        </TabsList>
      </Tabs>,
    );
    expect(html).toContain("Review");
  });
});
