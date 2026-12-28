// spec/sitePages.md, "Every site serves public pages and each special page has one site"
import { useEffect, useRef } from "react";
import {
  ConnectPageView,
  HomeHelpPageView,
  JoinView,
  type LegalText,
  LanesPageView,
  LegalDocument,
  NotFoundView,
  PageShell,
  PhonePageView,
  PhotosCheckPageView,
  PhotosMinePageView,
  PhotosViewPageView,
  PhotoUploadPageView,
  useConnectPage,
  useHomeHelpPage,
  useJoin,
  useLanesPage,
  usePhonePage,
  usePhotosCheckPage,
  usePhotosMinePage,
  usePhotosViewPage,
  usePhotoUploadPage,
} from "@thenetwork/ui/site";
import type { Brand } from "../../../packages/core/src/generated/brandIdentity.ts";
import type { SitePage } from "../../../packages/core/src/generated/sitePages.ts";
import { LandingPageClient } from "./LandingPage.tsx";
import type { SiteData } from "./site.ts";
import { captureAttributionFromLocation, clearStoredAttribution, sendSiteEvent } from "./telemetry.ts";

/** The page to show: a legal page carries its text, which only the prerender reads. */
export type SiteView =
  | { page: Exclude<SitePage, "PrivacyPage" | "TermsPage" | "UpdateHandoffPage"> }
  | { page: "PrivacyPage" | "TermsPage"; legal: LegalText };

export interface AppProps {
  /** The brand record of the site. */
  brand: Brand;
  /** The page of the site. */
  view: SiteView;
  /** The landing links, the join age, the consent text and the security check key. */
  site: SiteData;
}

/**
 * One page of one site. Every brand uses the same parts; only the brand record and the site data differ.
 * @model spec/sitePages.md
 */
export function App({ brand, view, site }: AppProps) {
  switch (view.page) {
    case "LandingPage":
      return <LandingPageClient brand={brand} site={site} />;
    case "PrivacyPage":
    case "TermsPage":
      return (
        <PageShell brand={brand}>
          <LegalDocument app={brand.app} text={view.legal} />
        </PageShell>
      );
    case "NotFoundPage":
      return (
        <PageShell brand={brand}>
          <NotFoundView name={brand.name} />
        </PageShell>
      );
    case "JoinPage":
      return (
        <PageShell brand={brand}>
          <Join brand={brand} site={site} />
        </PageShell>
      );
    case "PhonePage":
      return (
        <PageShell brand={brand}>
          <PhoneChange site={site} />
        </PageShell>
      );
    case "LanesPage":
      return (
        <PageShell brand={brand}>
          <Lanes brand={brand} site={site} />
        </PageShell>
      );
    case "ConnectPage":
      return (
        <PageShell brand={brand}>
          <Connect site={site} />
        </PageShell>
      );
    case "HomeHelpPage":
      return (
        <PageShell brand={brand}>
          <HomeHelp site={site} />
        </PageShell>
      );
    case "PhotosAddPage":
      return (
        <PageShell brand={brand}>
          <PhotosAdd />
        </PageShell>
      );
    case "PhotosCheckPage":
      return (
        <PageShell brand={brand}>
          <PhotosCheck />
        </PageShell>
      );
    case "PhotosMinePage":
      return (
        <PageShell brand={brand}>
          <PhotosMine />
        </PageShell>
      );
    case "PhotosViewPage":
      return (
        <PageShell brand={brand}>
          <PhotosView />
        </PageShell>
      );
    default: {
      const unknownView: never = view;
      return unknownView;
    }
  }
}

type PartProps = Pick<AppProps, "brand" | "site">;

/**
 * The browser join flow over the join state of `useJoin`.
 * @model spec/browserJoin.md
 */
function Join({ brand, site }: PartProps) {
  const join = useJoin({ app: brand.app, siteKey: site.turnstileSiteKey, pageMinAge: site.minJoinAge, pageInviteOnly: brand.joinMode === "InviteOnly" });
  const viewSentRef = useRef(false);
  const doneSentRef = useRef(false);
  const underageSentRef = useRef(false);
  useEffect(() => {
    if (viewSentRef.current) return;
    viewSentRef.current = true;
    captureAttributionFromLocation();
    sendSiteEvent("signup_started", { app: brand.app.toLowerCase() });
  }, [brand.app]);
  useEffect(() => {
    if (join.page.screen === "Blocked" && join.page.reason === "UnderAge") {
      clearStoredAttribution();
      if (!underageSentRef.current) {
        underageSentRef.current = true;
        sendSiteEvent("join_underage_declined", { app: brand.app.toLowerCase() });
      }
      return;
    }
    if (join.page.screen === "Done" && !doneSentRef.current) {
      doneSentRef.current = true;
      sendSiteEvent("signup_verified", { app: brand.app.toLowerCase() });
      clearStoredAttribution();
    }
  }, [brand.app, join.page.reason, join.page.screen]);
  return (
    <JoinView
      app={brand.app}
      {...join}
      consentText={site.consentText}
      homeLabel={`Back to ${brand.name}`}
      blockedMessages={{
        UnderAge: `You must be ${join.minJoinAge} or older to join ${brand.name}. We keep your age with your phone number, so this rule still works if you try again.`,
        InviteOnly: `${brand.name} is not open to new members right now. Please try again later.`,
      }}
    />
  );
}

type StepPartProps = Pick<AppProps, "site">;

/**
 * The phone change page over the phone page state of `usePhonePage`.
 * @model spec/phonePage.md
 */
function PhoneChange({ site }: StepPartProps) {
  return <PhonePageView {...usePhonePage({ siteKey: site.turnstileSiteKey })} />;
}

/**
 * The Network lanes page over the lanes page state of `useLanesPage`.
 * @model spec/lanesPage.md
 */
function Lanes({ brand, site }: PartProps) {
  return <LanesPageView app={brand.app} {...useLanesPage({ siteKey: site.turnstileSiteKey })} />;
}

/**
 * Profile-building hub (`/connect`): copy the AI agent prompt or connect Google in one tap.
 */
function Connect({ site }: StepPartProps) {
  return (
    <ConnectPageView
      {...useConnectPage({ siteKey: site.turnstileSiteKey })}
      agentPrompt={site.links.prompt}
      skillUrl={site.links.skillUrl}
      messagesHref={site.links.messagesHref || undefined}
    />
  );
}

/**
 * The home-help address page over the home-help page state of `useHomeHelpPage`.
 * @model spec/homeHelpPage.md
 */
function HomeHelp({ site }: StepPartProps) {
  return <HomeHelpPageView {...useHomeHelpPage({ siteKey: site.turnstileSiteKey })} />;
}

/**
 * The photo upload page over the photo upload state of `usePhotoUploadPage`. The photo consent comes from the link status.
 * @model spec/photoUploadPage.md
 */
function PhotosAdd() {
  return <PhotoUploadPageView {...usePhotoUploadPage()} />;
}

/**
 * The photo check page over the photo check state of `usePhotosCheckPage`.
 * @model spec/photosCheckPage.md
 */
function PhotosCheck() {
  return <PhotosCheckPageView {...usePhotosCheckPage()} />;
}

/**
 * The my photos page over the photo holdings state of `usePhotosMinePage`.
 * @model spec/photosMinePage.md
 */
function PhotosMine() {
  return <PhotosMinePageView {...usePhotosMinePage()} />;
}

/**
 * The photo view page over the photo view state of `usePhotosViewPage`.
 * @model spec/photosViewPage.md
 */
function PhotosView() {
  return <PhotosViewPageView {...usePhotosViewPage()} />;
}
