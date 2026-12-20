// Re-implementation of components/ui/button.tsx without Radix or cva.
import { cn } from "./cn.mjs";

const VARIANTS = {
  default: "bg-primary text-primary-foreground shadow-sm hover:bg-primary/90",
  destructive: "bg-destructive text-destructive-foreground shadow-sm hover:bg-destructive/90",
  outline: "border border-input bg-background shadow-sm hover:bg-accent hover:text-accent-foreground",
  secondary: "bg-secondary text-secondary-foreground shadow-sm hover:bg-secondary/80",
  ghost: "hover:bg-accent hover:text-accent-foreground",
  link: "text-primary underline-offset-4 hover:underline",
};
const SIZES = { default: "min-h-11 px-5 py-2", sm: "min-h-9 px-3 text-sm", lg: "min-h-12 px-8" };

export function Button({ variant = "default", size = "default", className, type = "button", ...props }) {
  return (
    <button
      type={type}
      className={cn(
        "inline-flex max-w-full items-center justify-center gap-2 whitespace-normal rounded-full text-center text-sm font-medium transition duration-150 ease-out focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring active:scale-[0.98] disabled:pointer-events-none disabled:opacity-50 motion-reduce:transition-none motion-reduce:active:scale-100",
        VARIANTS[variant],
        SIZES[size],
        className,
      )}
      {...props}
    />
  );
}
