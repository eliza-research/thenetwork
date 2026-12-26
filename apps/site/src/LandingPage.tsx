// spec/landingEntry.md, "The landing page has one prompt, the agent tiles and nothing else to read"
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { LandingView } from "@thenetwork/ui/site";
import { useLanding } from "./useLanding.ts";
import type { Brand } from "../../../packages/core/src/generated/brandIdentity.ts";
import type { SiteData } from "./site.ts";
import {
  captureAttributionFromLocation,
  enrichLandingLinks,
  readAttributionFromLocation,
  sendSiteEvent,
} from "./telemetry.ts";

export interface LandingPageProps {
  brand: Brand;
  site: SiteData;
}

const noopSubscribe = () => () => {};
const isClientSnapshot = () => true;
const isServerSnapshot = () => false;

/**
 * The landing page over the landing state of `useLanding`.
 * Isolated into its own module so the client bundle does not eagerly pull non-landing pages or Radix controls.
 * @model spec/landingEntry.md
 */
export function LandingPageClient({ brand, site }: LandingPageProps) {
  const hydrated = useSyncExternalStore(noopSubscribe, isClientSnapshot, isServerSnapshot);
  const links = useMemo(
    () => (hydrated ? enrichLandingLinks(site.links, readAttributionFromLocation()) : site.links),
    [hydrated, site.links],
  );
  const landing = useLanding(links, { app: brand.app.toLowerCase() });
  const sentRef = useRef(false);
  useEffect(() => {
    if (sentRef.current) return;
    sentRef.current = true;
    captureAttributionFromLocation();
    sendSiteEvent("site_visit", { app: brand.app.toLowerCase() });
  }, [brand.app]);
  return <LandingView brand={brand} {...landing} />;
}
