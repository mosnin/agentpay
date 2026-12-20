// Re-implementation of components/ui/badge.tsx.
import { cn } from "./cn.mjs";

const VARIANTS = {
  default: "border-transparent bg-primary text-primary-foreground shadow",
  secondary: "border-transparent bg-secondary text-secondary-foreground",
  destructive: "border-transparent bg-destructive text-destructive-foreground shadow",
  warning: "border-warning/30 bg-warning/10 text-warning",
  outline: "text-foreground",
};

export function Badge({ variant = "default", className, ...props }) {
  return <span className={cn("inline-flex items-center rounded-md border px-2.5 py-0.5 text-xs font-semibold", VARIANTS[variant], className)} {...props} />;
}
