// Umami runs on stats.staaash.org. The website ID is public: it ships in
// every page.
/** Starlight head entries that load Umami. */
export const umamiHead = [
  {
    tag: "script",
    attrs: {
      src: "https://stats.staaash.org/script.js",
      defer: true,
      "data-website-id": "0c1d81dc-326f-4c8e-816a-a787d8fa4984",
      "data-domains": "staaash.org",
    },
  },
];
