declare const isJson: unique symbol;

/**
 * JSON as text. A plain string or list is not enough: PostgreSQL would take a
 * JavaScript list for one of its own arrays, and a string for JSON itself.
 */
export type JsonText = string & { readonly [isJson]: true };

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue | undefined };

export const toJson = (value: unknown) => JSON.stringify(value) as JsonText;
