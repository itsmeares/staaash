import { AppLink } from "@/components/app-link";
import type * as React from "react";

import { cn } from "@staaash/ui/utils";

export type BreadcrumbItem = {
  id: string;
  label: string;
  href: string;
  /** Highlight the crumb while an item is dragged over it. */
  isDropTarget?: boolean;
  onDragOver?: (event: React.DragEvent<HTMLAnchorElement>) => void;
  onDragLeave?: (event: React.DragEvent<HTMLAnchorElement>) => void;
  onDrop?: (event: React.DragEvent<HTMLAnchorElement>) => void;
};

/**
 * Path links ending in the current location, rendered as the page title.
 * Phones show only the parent link and keep the title on one line.
 */
export function Breadcrumbs({
  items,
  className,
}: {
  items: BreadcrumbItem[];
  className?: string;
}) {
  return (
    <nav
      aria-label="Breadcrumb"
      className={cn(
        "flex flex-wrap items-baseline max-sm:flex-nowrap",
        items.length > 1 && "max-sm:basis-full",
        className,
      )}
    >
      {items.map((item, index) => {
        if (index === items.length - 1) {
          return (
            <h1
              key={item.id}
              className="m-0 min-w-0 font-heading text-headline leading-tight font-semibold tracking-tight text-foreground max-sm:truncate max-xs:text-xl"
            >
              {item.label}
            </h1>
          );
        }
        return (
          <AppLink
            key={item.id}
            className={cn(
              "text-label text-muted-foreground transition-colors duration-150 after:px-1.75 after:font-light after:text-muted-foreground/30 after:content-['/'] hover:text-foreground motion-reduce:transition-none max-sm:max-w-[40%] max-sm:shrink-0 max-sm:truncate",
              index < items.length - 2 && "max-sm:hidden",
              item.isDropTarget && "text-foreground",
            )}
            href={item.href}
            onDragOver={item.onDragOver}
            onDragLeave={item.onDragLeave}
            onDrop={item.onDrop}
          >
            <span
              className={cn(
                "rounded-xs",
                item.isDropTarget && "bg-primary/12 ring-2 ring-primary/45",
              )}
            >
              {item.label}
            </span>
          </AppLink>
        );
      })}
    </nav>
  );
}
