import { links } from "./links";

// Desktop file names carry the version, so each download looks up its name in
// the update list the desktop app reads: [list, end of the file name].
const lists = {
  windows: ["latest.yml", "x64.exe"],
  macos: ["latest-mac.yml", ".dmg"],
  linux: ["latest-linux.yml", ".AppImage"],
} as const;

export type System = keyof typeof lists;
export const systems = Object.keys(lists) as System[];

/** The newest file for a system, or null when GitHub does not say. */
export async function findDownload(system: System) {
  const [list, ending] = lists[system];
  const text = await fetch(`${links.latestRelease}/download/${list}`)
    .then((response) => (response.ok ? response.text() : ""))
    .catch(() => "");
  const version = text.match(/^version: (\S+)/m)?.[1];
  const file = [...text.matchAll(/url: (\S+)/g)]
    .map(([, name]) => name)
    .find((name) => name?.endsWith(ending));
  return version && file
    ? `${links.githubReleases}/download/v${version}/${file}`
    : null;
}
