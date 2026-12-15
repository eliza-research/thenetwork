// spec/brandIdentity.md, "Each site has one brand record with its name, domain, app, keyword, join mode, accent, logo and headline"
import type { ComponentProps, ReactNode } from "react";
import type { Brand } from "../../../core/src/generated/brandIdentity.ts";
import { cn, focusRing } from "../lib/cn.ts";
import { BrandMark } from "./BrandMark.tsx";

export type WordmarkProps = ComponentProps<"a"> & {
  /** The brand record of the site. The mark draws its logo and the text is its name. */
  brand: Brand;
  /** The text beside the logo, such as the domain on a connector page; the brand name when left out. */
  children?: ReactNode;
};

/**
 * The header mark of a site: the logo and the name, as a link to the landing page.
 * Its rules come from `spec/brandIdentity.md`, a spec of decisions with no state of its own.
 */
export function Wordmark({ brand, href = "/", className, children, ...props }: WordmarkProps) {
  const text = typeof children === "string" && !children.trim() ? brand.name : children ?? brand.name;
  const home = typeof href === "string" && href.trim() ? href.trim() : "/";
  return (
    <a href={home} className={cn(focusRing, "inline-flex items-center gap-2.5 rounded-md text-lg font-semibold tracking-tight text-foreground no-underline", className)} {...props}>
      <BrandMark logo={brand.logo} />
      {text}
    </a>
  );
}
