// The picture a chat app or social site shows when someone pastes a link.
// Every image is 1200 wide, and 630 high unless it says otherwise.

/** @param {string} file @param {string} alt @param {number} [height] */
export const previewImage = (file, alt, height = 630) =>
  [
    { property: "og:image", content: `https://staaash.org/${file}` },
    { property: "og:image:width", content: "1200" },
    { property: "og:image:height", content: String(height) },
    { property: "og:image:alt", content: alt },
    { name: "twitter:image", content: `https://staaash.org/${file}` },
  ].map((attrs) => ({ tag: "meta", attrs }));
