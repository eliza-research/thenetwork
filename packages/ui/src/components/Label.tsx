import type { ComponentProps } from "react";
import * as LabelPrimitive from "@radix-ui/react-label";
import { cn } from "../lib/cn.ts";

export type LabelProps = ComponentProps<typeof LabelPrimitive.Root>;

/** The name of a control: point `htmlFor` at the control's id, or wrap the control. */
export function Label({ className, children, ...props }: LabelProps) {
  if (children == null || children === false || (typeof children === "string" && !children.trim())) return null;
  return (
    <LabelPrimitive.Root
      className={cn("flex items-center gap-2 text-sm font-medium text-foreground has-disabled:text-muted-foreground peer-disabled:text-muted-foreground", className)}
      {...props}
    >
      {children}
    </LabelPrimitive.Root>
  );
}
