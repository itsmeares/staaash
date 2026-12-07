import path from "node:path";

/** Opening these runs them, so a link must never open one. */
const RUNS_CODE = new Set(
  (
    "exe msi msix msp appx application appref-ms bat cmd com scr pif cpl msc " +
    "ps1 psm1 vbs vbe js jse wsf wsh hta chm lnk url reg inf scf xll iqy " +
    "settingcontent-ms library-ms search-ms jar app command tool pkg mpkg " +
    "terminal workflow scpt sh bash zsh csh ksh fish run appimage desktop deb " +
    "rpm flatpakref snap py pyw pyc pyz rb pl"
  ).split(" "),
);

export const runsCode = (name: string) =>
  RUNS_CODE.has(path.extname(name).slice(1).toLowerCase());

export const isOpenLink = (arg: string) => /^staaash:/i.test(arg);

/** The server and ticket of a staaash://open link, or null for anything else. */
export const parseOpenLink = (link: string) => {
  const url = URL.parse(link);
  if (url?.protocol !== "staaash:" || url.hostname !== "open") return null;
  const server = URL.parse(url.searchParams.get("server") ?? "");
  const ticket = url.searchParams.get("ticket");
  if (!server || !/^https?:$/.test(server.protocol) || !ticket) return null;
  return { server: server.origin, ticket };
};

/**
 * One folder per account, named so every system can hold it. The server is
 * in it too: one email can have an account on two servers.
 */
export const accountFolderName = (email: string, serverUrl: string) => {
  const url = URL.parse(serverUrl);
  // http and https on one address may be two different drives.
  const where = !url
    ? "drive"
    : url.protocol === "https:"
      ? url.host
      : `${url.host}, ${url.protocol.slice(0, -1)}`;
  return (
    `${email} (${where})`
      .replace(/[<>:"/\\|?*]/g, "_")
      // A name can't end in a dot or space on Windows.
      .replace(/[. ]+$/, "_")
  );
};
