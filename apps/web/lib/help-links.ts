import { formatVersionLabel } from "@staaash/config/version";

const REPO = "https://github.com/itsmeares/staaash";

export const helpLinks = {
  guides: "https://staaash.org/docs/",
  filesMissing:
    "https://staaash.org/docs/troubleshooting/#staaash-cant-find-its-files",
  question: `${REPO}/discussions`,
  repo: REPO,
};

/** A new bug report with what the person can't easily look up filled in. */
export const bugReportUrl = (
  version: string,
  problem?: { message: string; page: string },
) => {
  const url = new URL(`${REPO}/issues/new`);
  url.searchParams.set("template", "bug_report.yml");
  url.searchParams.set(
    "environment",
    `Staaash version: ${formatVersionLabel(version)}\nBrowser: ${navigator.userAgent}`,
  );
  if (problem) {
    url.searchParams.set(
      "logs",
      `Page: ${problem.page}\nError: ${problem.message}`,
    );
  }
  return url.toString();
};
