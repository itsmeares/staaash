import type { LucideIcon } from "lucide-react";
import { Children, type ReactNode } from "react";

import { SettingsGroup, useSettingsSearch } from "@/components/settings-layout";
import { cn } from "@staaash/ui/utils";

/** One way in, or what guards it, and whether it is on. */
export function SignInTile({
  icon: Icon,
  name,
  detail,
  isOn,
  children,
}: {
  icon: LucideIcon;
  name: string;
  detail: string;
  isOn: boolean;
  children: ReactNode;
}) {
  return (
    <section
      aria-label={name}
      className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 rounded-2xl border border-border bg-card p-4 data-setting-match:bg-primary/7 sm:min-h-40 sm:grid-cols-1 sm:grid-rows-[auto_1fr_auto] sm:items-start sm:gap-3.5"
      {...useSettingsSearch(name, detail)}
    >
      <span
        className={cn(
          "grid size-9 place-items-center rounded-full",
          isOn
            ? "bg-success/16 text-success-foreground"
            : "bg-hover text-muted-foreground",
        )}
      >
        <Icon aria-hidden className="size-4.5" />
      </span>
      <div className="grid gap-0.5">
        <h4 className="m-0 font-sans text-body font-semibold">{name}</h4>
        <p className="m-0 text-label text-muted-foreground">{detail}</p>
      </div>
      <div>{children}</div>
    </section>
  );
}

/** What someone signs in with, one tile each. */
export function SignInTiles({ children }: { children: ReactNode }) {
  const count = Children.toArray(children).length;
  if (!count) return null;
  return (
    <SettingsGroup title="Signing in">
      <div
        className={cn(
          "grid gap-3",
          count % 3 ? "sm:grid-cols-2" : "sm:grid-cols-3",
        )}
      >
        {children}
      </div>
    </SettingsGroup>
  );
}
