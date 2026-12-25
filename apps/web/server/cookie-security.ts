import { env } from "@/lib/env";

/** Each proxy adds its own value; the first is what the visitor used. */
export const getForwardedProtocol = (headers: Pick<Headers, "get">) =>
  headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase() || null;

export const resolveSecureCookie = ({
  headers,
  url,
}: Pick<Request, "headers" | "url">) =>
  env.SECURE_COOKIES ??
  (getForwardedProtocol(headers) ?? new URL(url).protocol.slice(0, -1)) ===
    "https";
