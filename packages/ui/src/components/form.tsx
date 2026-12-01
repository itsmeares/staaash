import { Form as FormPrimitive } from "@base-ui/react/form";
import type React from "react";
import { cn } from "../utils";

export function Form({
  className,
  ...props
}: FormPrimitive.Props): React.ReactElement {
  return (
    <FormPrimitive
      className={cn("flex w-full flex-col gap-4", className)}
      data-slot="form"
      {...props}
    />
  );
}
