import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

// Teach tailwind-merge the custom tokens from packages/ui/styles/theme.css so they are
// grouped correctly (for example `text-label` is a size, not a color).
const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      text: ["tab", "label", "meta", "body", "headline", "display"],
      radius: ["xs"],
      shadow: ["floating", "selection-bar"],
      spacing: ["sidebar", "rail"],
    },
  },
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
