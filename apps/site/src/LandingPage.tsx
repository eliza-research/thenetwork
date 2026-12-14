// spec/landingEntry.md, "The landing page has one prompt, the agent tiles and nothing else to read"
import { useEffect, useRef } from "react";
import { LandingView, useLanding } from "@thenetwork/ui";
import type { Brand } from "../../../packages/core/src/generated/brandIdentity.ts";
import type { SiteData } from "./site.ts";
import { captureAttributionFromLocation, sendSiteEvent } from "./telemetry.ts";

export interface LandingPageProps {
  brand: Brand;
  site: SiteData;
}

/**
 * The landing page over the landing state of `useLanding`.
 * Isolated into its own module so the client bundle does not eagerly pull non-landing pages or Radix controls.
 * @model spec/landingEntry.md
 */
export function LandingPageClient({ brand, site }: LandingPageProps) {
  const landing = useLanding(site.links, cta => sendSiteEvent("cta_triggered", { cta, app: brand.app.toLowerCase() }));
  const sentRef = useRef(false);
  useEffect(() => {
    if (sentRef.current) return;
    sentRef.current = true;
    captureAttributionFromLocation();
    sendSiteEvent("site_visit", { app: brand.app.toLowerCase() });
  }, [brand.app]);
  return <LandingView brand={brand} {...landing} />;
}
