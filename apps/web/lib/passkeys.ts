import {
  browserSupportsWebAuthn,
  startAuthentication,
  startRegistration,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/browser";

import { api, ApiError, read } from "@/lib/api";

/** Browsers offer passkeys only over HTTPS or on localhost, and at a name. */
export const canUsePasskeys = () =>
  browserSupportsWebAuthn() && !/^[\d.]+$|:/.test(window.location.hostname);

/** What the person did with the browser's own window, or null after a cancel. */
const answered = async <T>(asked: Promise<T>) => {
  try {
    return await asked;
  } catch (error) {
    const { name } = error as Error;
    if (name === "NotAllowedError" || name === "AbortError") return null;
    throw new ApiError(
      400,
      name === "InvalidStateError"
        ? "This device already has a passkey for your account."
        : "Your browser could not use a passkey here.",
    );
  }
};

/** Null when the person changed their mind. */
export const signInWithPasskey = async () => {
  const optionsJSON = (await read(
    api.api.auth.passkey.options.$post(),
  )) as PublicKeyCredentialRequestOptionsJSON;
  const response = await answered(startAuthentication({ optionsJSON }));
  return response && read(api.api.auth.passkey.$post({ json: { response } }));
};

/** False when the person changed their mind. */
export const addPasskey = async (password?: string) => {
  const optionsJSON = (await read(
    api.api.user.passkeys.options.$post({ json: { password } }),
  )) as PublicKeyCredentialCreationOptionsJSON;
  const response = await answered(startRegistration({ optionsJSON }));
  if (!response) return false;
  await read(api.api.user.passkeys.$post({ json: { response } }));
  return true;
};
