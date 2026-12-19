import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { initial } from "@thenetwork/core/rules/photoUploadPage";
import { PhotoUploadPageView } from "../src/components/PhotoUploadPageView.tsx";

const view = (savedCount: number) => (
  <PhotoUploadPageView
    page={{ ...initial, screen: "PhotoDone" as const, savedCount }}
    fileNames={[]}
    refused={[]}
    consentText=""
    onChoose={() => {}}
    onConsentChange={() => {}}
    onUpload={() => {}}
    onRetry={() => {}}
  />
);

describe("PhotoUploadPageView", () => {
  test("an unusable saved count reads as no photos saved", () => {
    for (const count of [Number.NaN, Number.POSITIVE_INFINITY, -2, 0]) {
      const html = renderToStaticMarkup(view(count));
      expect(html).toContain("No photos saved");
      expect(html).not.toContain("NaN");
    }
  });
  test("a real saved count still reads out, whole", () => {
    expect(renderToStaticMarkup(view(1))).toContain("1 photo saved");
    expect(renderToStaticMarkup(view(3.7))).toContain("3 photos saved");
  });
});
