import type { ComponentProps } from "react";
import * as LabelPrimitive from "@radix-ui/react-label";
import { cn } from "../lib/cn.ts";

export type LabelProps = ComponentProps<typeof LabelPrimitive.Root>;

/** The name of a control: point `htmlFor` at the control's id, or wrap the control. */
export function labelLabelOf(label: string | undefined): string | undefined {
  return label?.trim() || undefined;
}

export function Label({ className, "aria-label": ariaLabel, ...props }: LabelProps) {
  return (
    <LabelPrimitive.Root
      aria-label={labelLabelOf(ariaLabel)}
      className={cn("flex items-center gap-2 text-sm font-medium text-foreground has-disabled:text-muted-foreground peer-disabled:text-muted-foreground", className)}
      {...props}
    />
  );
}
