/**
 * The browser's own words for a lost connection ("Failed to fetch") mean
 * nothing to people. The desktop app's sync has its own words for it.
 */
export const reachServer = async <T>(call: Promise<T>): Promise<T> => {
  try {
    return await call;
  } catch (error) {
    if (!(error instanceof TypeError) || typeof window === "undefined")
      throw error;
    throw new Error("Couldn't reach the server.", { cause: error });
  }
};
