import type { ComponentProps } from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "../lib/cn.ts";

const alertVariants = cva("rounded-md border-l-4 bg-muted px-4 py-3 text-sm text-foreground", {
  variants: { variant: { info: "border-border", ok: "border-ok", warn: "border-warn", destructive: "border-destructive" } },
  defaultVariants: { variant: "info" },
});

export type AlertProps = ComponentProps<"div"> & Omit<VariantProps<typeof alertVariants>, "variant"> & {
  /** Canonical variant, or the `error`/`success`/`warning` aliases. */
  variant?: VariantProps<typeof alertVariants>["variant"] | "error" | "success" | "warning";
};

/** The canonical variant for an alias (`error` -> `destructive`, `success` -> `ok`, `warning` -> `warn`). */
export function normalizedAlertVariant(variant: string | null | undefined): VariantProps<typeof alertVariants>["variant"] {
  const key = typeof variant === "string" ? variant.trim().toLowerCase() : variant;
  return key === "error" ? "destructive" : key === "success" ? "ok" : key === "warning" ? "warn" : key === "info" || key === "ok" || key === "warn" || key === "destructive" ? key : undefined;
}

/** A message about what just happened. `warn` and `destructive` interrupt a screen reader; the others wait their turn. */
export function Alert({ variant, className, ...props }: AlertProps) {
  const normalizedVariant = normalizedAlertVariant(variant);
  const urgent = normalizedVariant === "warn" || normalizedVariant === "destructive";
  return <div role={urgent ? "alert" : "status"} className={cn(alertVariants({ variant: normalizedVariant }), className)} {...props} />;
}
