import { authService } from "./service";
import { SESSION_COOKIE_NAME } from "./session";

/** Signs a person in and returns what their browser sends. */
export const signInBrowser = async (userId: string) => {
  const { sessionToken } = await authService.createSession(userId, {});
  const headers = {
    cookie: `${SESSION_COOKIE_NAME}=${sessionToken}`,
    host: "localhost:3000",
    origin: "http://localhost:3000",
  };
  return { sessionToken, headers };
};
