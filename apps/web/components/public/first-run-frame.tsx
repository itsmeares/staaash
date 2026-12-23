import type { ReactNode, Ref } from "react";

import { DriveGlyph } from "@staaash/ui/drive-glyph";
import { cn } from "@staaash/ui/utils";

import { EntryBackground } from "./entry-background";
import styles from "./first-run.module.css";

/** The halftone page every first-run screen sits on. */
export function FirstRunFrame({
  name,
  step,
  ref,
  children,
}: {
  name: string;
  step?: string;
  ref?: Ref<HTMLElement>;
  children: ReactNode;
}) {
  return (
    <main
      className={cn("dark", styles.frame)}
      data-step={step}
      id="main-content"
      ref={ref}
    >
      <div aria-hidden className="absolute inset-0 -z-10">
        <EntryBackground />
        <div className={styles.shade} />
      </div>

      <div className={cn(styles.brand, styles.readable)}>
        <DriveGlyph className="w-7" />
        {name}
      </div>
      {children}
    </main>
  );
}
