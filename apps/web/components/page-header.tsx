import type * as React from "react";

type PageHeaderProps = {
  title: React.ReactNode;
  description?: React.ReactNode;
  /** Extra content next to the title, such as a count badge. */
  meta?: React.ReactNode;
  actions?: React.ReactNode;
};

export function PageHeader({
  title,
  description,
  meta,
  actions,
}: PageHeaderProps) {
  return (
    <header
      className="flex flex-wrap items-start justify-between gap-x-4.5 gap-y-3"
      data-slot="page-header"
    >
      {/* Actions that fit stay beside the title; wider ones wrap below it. */}
      <div className="grid min-w-0 flex-1 basis-56 gap-1.5">
        <div className="flex flex-wrap items-center gap-2.5">
          <h1 className="m-0 font-heading text-headline font-semibold tracking-tight text-foreground">
            {title}
          </h1>
          {meta}
        </div>
        {description ? (
          <p className="m-0 max-w-[64ch] text-meta text-muted-foreground">
            {description}
          </p>
        ) : null}
      </div>
      {actions ? (
        <div className="flex flex-wrap items-center gap-2">{actions}</div>
      ) : null}
    </header>
  );
}
