import { Field, FieldError, FieldLabel } from "@staaash/ui/components/field";
import { Input, type InputProps } from "@staaash/ui/components/input";
import type { ComponentProps } from "react";

import { pinInputProps, pinProblem } from "./locked-client";

/** A PIN field that says under the box what is wrong with it. */
export function PinField({
  label,
  size,
  autoFocus,
  ...field
}: {
  label: string;
  size: InputProps["size"];
  autoFocus?: boolean;
} & Pick<
  ComponentProps<typeof Field>,
  "name" | "validate" | "validationMode"
>) {
  return (
    <Field {...field}>
      <FieldLabel>{label}</FieldLabel>
      <Input {...pinInputProps} autoFocus={autoFocus} size={size} />
      <FieldError />
    </Field>
  );
}

/** New PIN and Confirm new PIN, for a form that checks each field on leaving it. */
export function NewPinFields({
  size,
  autoFocus,
}: {
  size: InputProps["size"];
  autoFocus?: boolean;
}) {
  return (
    <>
      <PinField
        autoFocus={autoFocus}
        label="New PIN"
        name="pin"
        size={size}
        validate={(value) => pinProblem(typeof value === "string" ? value : "")}
      />
      <PinField
        label="Confirm new PIN"
        name="repeat"
        size={size}
        validate={(value, values) =>
          value === values.pin ? null : "The two PINs are not the same."
        }
      />
    </>
  );
}
