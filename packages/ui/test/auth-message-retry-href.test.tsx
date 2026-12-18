import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { AuthMessageView } from "../src/components/AuthMessageView.tsx";

const render = (retryHref: string) =>
  renderToStaticMarkup(<AuthMessageView app="Ntwrk" view="PleaseRetryView" retryHref={retryHref} />);

describe("AuthMessageView retry href", () => {
  it("keeps a same-site path and rejects protocol-relative spellings", () => {
    expect(render("/oauth/consents")).toContain('href="/oauth/consents"');
    expect(render("/oauth/consents?next=/lanes")).toContain('href="/oauth/consents?next=/lanes"');
    for (const href of ["//evil.example", "/\\evil.example", "/\t/evil.example", "/\n/evil.example", "https://evil.example"]) {
      expect(render(href)).not.toContain(">Try again<");
    }
  });
});
