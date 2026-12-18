// spec/landingEntry.md, "The Copy button shows only when the page script runs"
import { StrictMode } from "react";
import { hydrateRoot } from "react-dom/client";
import { turnstileSiteKey } from "@thenetwork/ui/site";
import { LandingPageClient } from "./LandingPage.tsx";
import { pageNeedsScript, readRoot } from "./site.ts";
import "./main.css";

const root = document.getElementById("root");
const found = root ? readRoot(root, turnstileSiteKey()) : undefined;

if (root && found && pageNeedsScript(found.page)) {
  const { brand, data } = found;
  const page = found.page;
  if (page === "LandingPage") {
    hydrateRoot(
      root,
      <StrictMode>
        <LandingPageClient brand={brand} site={data} />
      </StrictMode>,
    );
  } else {
    void import("./App.tsx").then(({ App }) => {
      hydrateRoot(
        root,
        <StrictMode>
          <App brand={brand} view={{ page }} site={data} />
        </StrictMode>,
      );
    });
  }
}
