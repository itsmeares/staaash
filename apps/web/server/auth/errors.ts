const authErrors = {
  ACCESS_DENIED: [403, "You do not have access to that surface."],
  INVALID_IDENTIFIER: [400, "Enter a valid email address."],
  INVALID_CREDENTIALS: [401, "That email and password don't match."],
  CURRENT_PASSWORD_WRONG: [400, "That is not your current password."],
  NOT_SIGNED_IN: [401, "Not signed in."],
  PASSWORD_INVALID: [400, "Password must be 12-128 characters."],
  PASSWORD_CONFIRMATION_MISMATCH: [400, "Passwords do not match."],
  PASSWORD_CHANGE_REQUIRED: [403, "Change your password before continuing."],
  SETUP_ALREADY_COMPLETED: [409, "Initial setup has already been completed."],
  SETUP_REQUIRED: [
    409,
    "Initial setup must be completed before sign-in is available.",
  ],
  STORAGE_ID_COLLISION: [
    409,
    "Could not allocate a storage ID. Please try again.",
  ],
  USER_ALREADY_EXISTS: [409, "A user with that email already exists."],
  USER_NOT_FOUND: [404, "That user does not exist."],
  USER_IS_OWNER: [403, "Owner account cannot be changed here."],
  CURRENT_SESSION_REVOKE_BLOCKED: [
    400,
    "You cannot revoke the current session.",
  ],
  DEVICE_CODE_INVALID: [400, "That sign-in code is invalid, used, or expired."],
  DEVICE_REQUEST_INVALID: [400, "That device sign-in request is invalid."],
  PASSWORD_LOGIN_DISABLED: [
    403,
    "Passwords are turned off. Use single sign-on.",
  ],
  OIDC_DISABLED: [404, "Single sign-on is not set up."],
  OIDC_FAILED: [400, "Single sign-on did not finish. Try again."],
  OIDC_ALREADY_LINKED: [
    409,
    "That single sign-on account is already connected to another account.",
  ],
  OIDC_CONNECT_FIRST: [
    409,
    "An account with that email already exists. Sign in with your password, then press Connect in Settings.",
  ],
  OIDC_NOT_INVITED: [
    403,
    "You don't have an account here. Ask the owner to invite you.",
  ],
  OIDC_INVITE_INVALID: [400, "That invite link is used, expired, or replaced."],
  OIDC_EMAIL_REQUIRED: [
    400,
    "Single sign-on did not share an email address, which a new account needs.",
  ],
  OIDC_LAST_SIGN_IN: [
    409,
    "Set a password first, or this account would have no way to sign in.",
  ],
  OIDC_OTHER_ACCOUNT: [
    403,
    "That single sign-on account belongs to someone else. Sign in with your own.",
  ],
  OIDC_USE_PASSWORD: [
    403,
    "Your account has a password. Use it on Forgot PIN.",
  ],
  KEY_FOLDER_INVALID: [
    400,
    "Pick one of your folders. Only keys for AI apps can be held to one folder.",
  ],
  KEY_AI_ONLY: [
    403,
    "This key is for AI apps. It works only through MCP, at /mcp.",
  ],
  KEY_READ_ONLY: [403, "This key is read only."],
  KEY_REQUIRED: [
    403,
    "MCP needs an API key. Make one in Settings, under Signed in.",
  ],
  ACCOUNT_DISABLED: [403, "This account is turned off. Ask the owner."],
  ACCOUNT_DELETING: [409, "This account is being deleted."],
  TURN_OFF_FIRST: [409, "Turn the account off before you delete it."],
  DELETE_CONFIRM_MISMATCH: [
    400,
    "Type their email exactly as shown to delete.",
  ],
  DELETE_RUNNING: [409, "The delete is still running."],
  CODE_REQUIRED: [401, "Enter the code from your authenticator app."],
  CODE_WRONG: [401, "That code is not right, or it was used already."],
  TWO_STEP_SETUP_EXPIRED: [400, "This setup is no longer good. Start again."],
  TWO_STEP_OFF: [409, "Two-step sign-in is off."],
  TWO_STEP_REQUIRED: [
    403,
    "The owner of this drive wants everyone to use two-step sign-in.",
  ],
  NO_PASSWORD: [409, "This is for accounts that sign in with a password."],
  PASSWORD_NEEDED: [403, "Enter your password first."],
  PASSKEY_NEEDS_DOMAIN: [
    409,
    "Passkeys need a domain name with HTTPS, not a number address.",
  ],
  PASSKEY_NOT_ADDED: [400, "That passkey could not be added. Try again."],
  PASSKEY_WRONG: [401, "That passkey doesn't work here. Use your password."],
} satisfies Record<string, [status: number, message: string]>;
export type AuthErrorCode = keyof typeof authErrors;

export class AuthError extends Error {
  readonly code: AuthErrorCode;
  readonly status: number;

  constructor(code: AuthErrorCode, message = authErrors[code][1]) {
    super(message);
    this.name = "AuthError";
    this.code = code;
    this.status = authErrors[code][0];
  }
}
