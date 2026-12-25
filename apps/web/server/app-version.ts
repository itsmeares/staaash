import { version as packageVersion } from "../package.json";
import { resolveRuntimeVersion } from "@staaash/config/version";

export const resolveAppVersion = () =>
  resolveRuntimeVersion({
    packageVersion,
    appVersion: process.env.APP_VERSION,
  });
