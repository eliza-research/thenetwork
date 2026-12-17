import type { ComponentProps } from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import { cn, focusRing } from "../lib/cn.ts";

const linkVariants = cva([focusRing, "rounded-sm font-medium underline-offset-4 transition-colors"], {
  variants: {
    variant: {
      inline: "text-primary underline hover:decoration-2",
      quiet: "text-foreground no-underline hover:underline",
    },
  },
  defaultVariants: { variant: "inline" },
});

export type LinkProps = ComponentProps<"a"> &
  VariantProps<typeof linkVariants> & {
    /** Gives the link's styles to the single child element, such as the link of a router. */
    asChild?: boolean;
  };

/** The `rel` as shown: a `_blank` link always carries `noopener noreferrer`, merged into any supplied tokens. */
export function blankTargetRel(target: string | undefined, rel: string | undefined): string | undefined {
  if (target?.trim().toLowerCase() !== "_blank") return rel;
  const tokens = (rel ?? "").split(/\s+/).filter((token) => token && token.toLowerCase() !== "opener");
  const present = new Set(tokens.map((token) => token.toLowerCase()));
  if (!present.has("noopener")) tokens.push("noopener");
  if (!present.has("noreferrer")) tokens.push("noreferrer");
  return tokens.join(" ");
}

/** A way to another page or place. `inline` sits in running text; `quiet` sits in navigation. For a link that looks like a button, use `Button` with `asChild`. */
export function Link({ variant, asChild = false, className, href, target, rel, ...props }: LinkProps) {
  const Comp = asChild ? Slot : "a";
  const shownHref = href?.trim() || undefined;
  const shownRel = blankTargetRel(target, rel);
  const shownTarget = target?.trim() || undefined;
  return <Comp className={cn(linkVariants({ variant }), className)} href={shownHref} target={shownTarget} rel={shownRel} {...props} />;
}
