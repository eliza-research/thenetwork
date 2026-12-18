import { ntwrkBrand, careerBrand, loveBrand, friendshipBrand } from "../../../core/src/generated/brandIdentity.ts";
import { privacyFor } from "../content/legal/index.ts";
import type { ComponentMeta } from "../lib/meta.ts";
import { LegalDocument } from "./LegalDocument.tsx";
import { NotFoundView } from "./NotFoundView.tsx";
import type { PageShellProps } from "./PageShell.tsx";

export const meta: ComponentMeta<PageShellProps> = {
  args: { brand: loveBrand, children: <NotFoundView name={loveBrand.name} /> },
  examples: {
    Network: { brand: ntwrkBrand, children: <NotFoundView name={ntwrkBrand.name} /> },
    Friendship: { brand: friendshipBrand, children: <NotFoundView name={friendshipBrand.name} /> },
    Career: { brand: careerBrand, children: <NotFoundView name={careerBrand.name} /> },
    Privacy: { brand: loveBrand, children: <LegalDocument app="Love" text={privacyFor.Love} /> },
  },
  play: {
    Default: ({ canvasElement }: { canvasElement: HTMLElement }) => {
      const hrefs = [...canvasElement.querySelectorAll("footer a")].map((a) => a.getAttribute("href"));
      if (hrefs.join(" ") !== "/privacy /terms") throw new Error(`The footer links ${hrefs.join(" ")}.`);
      if (!canvasElement.querySelector("main#main")) throw new Error("The skip link has no target.");
    },
  },
};
