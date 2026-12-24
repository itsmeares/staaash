// Draws the tray icons and the app icon from the Staaash drive shape. Run with
// `xvfb-run -a electron --no-sandbox scripts/tray-icons.cjs` after changing
// the shape; the PNGs in resources are committed.
const { app, BrowserWindow } = require("electron");
const { writeFileSync } = require("node:fs");
const path = require("node:path");

// The same drive as the app's DriveGlyph, on the 32-unit grid. The thicker edge
// keeps its outline visible at tray size, where 1 unit is under half a pixel.
const DRIVE = `<g transform="translate(0 3.5) scale(.889)"><path d="M7 2h22l6 14H1z" fill="#3e424a"/><rect x="1" y="13" width="34" height="14" rx="3.5" fill="#12161e" stroke="#2c3039" stroke-width="1.6"/><rect x="23" y="19" width="7" height="1.8" rx=".9" fill="#4a90ff"/></g>`;
// macOS tints template images and only reads their transparency, so the gap and
// the light are cut out. Drawn on the menu bar's 18-unit grid to stay sharp.
const TEMPLATE_DRIVE = `<g transform="scale(1.7778)"><path d="M4.9 3h8.2a1 1 0 0 1 .93.63L15.8 8H2.2l1.77-4.37A1 1 0 0 1 4.9 3z"/><path fill-rule="evenodd" d="M3 9h12a2 2 0 0 1 2 2v2a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2v-2a2 2 0 0 1 2-2zM11.5 11.5a.5.5 0 0 0 0 1h2.5a.5.5 0 0 0 0-1z"/></g>`;
// The sign on each state's badge, in currentColor.
const GLYPHS = {
  idle: null,
  syncing: `<g stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round">
    <path d="M20.5 24a3.5 3.5 0 0 1 6-2.5M27.5 24a3.5 3.5 0 0 1-6 2.5M26.8 19.6v2.4h-2.4M21.2 28.4V26h2.4"/></g>`,
  paused: `<rect x="21.2" y="20.5" width="2" height="7" rx=".6"/><rect x="24.8" y="20.5" width="2" height="7" rx=".6"/>`,
  attention: `<rect x="23" y="19.6" width="2" height="5.6" rx="1"/><circle cx="24" cy="27.6" r="1.2"/>`,
  offline: `<path d="M21 21l6 6M27 21l-6 6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>`,
};

// At 16 pixels those signs blur, so these sit on whole pixels, 2 units each.
const SMALL_GLYPHS = {
  syncing: `<path d="M20 18h4v2h-4zM26 18h2v4h-4v-2h2zM18 20h2v2h-2zM18 24h4v2h-2v2h-2zM26 24h2v2h-2zM22 26h4v2h-4z"/>`,
  paused: `<path d="M18 18h4v10h-4zM24 18h4v10h-4z"/>`,
  attention: `<path d="M22 17h2v7h-2zM22 26h2v2h-2z"/>`,
  offline: `<path d="M19 19l8 8M27 19l-8 8" stroke="currentColor" stroke-width="2.6" stroke-linecap="square"/>`,
};

// 20 pixels has room for round arrows.
const MEDIUM_GLYPHS = {
  ...SMALL_GLYPHS,
  syncing: `<path d="M18 23a5 5 0 0 1 8.6-3.5M28 23a5 5 0 0 1-8.6 3.5" stroke="currentColor" stroke-width="2" fill="none"/><path d="M28 17.5v5h-5zM18 28.5v-5h5z"/>`,
};

// Blue: working. Gray: not syncing, nothing to do. Yellow: needs you.
const BADGES = {
  syncing: { fill: "#2f7dff", sign: "#fff" },
  paused: { fill: "#7d828c", sign: "#fff" },
  attention: { fill: "#f2b035", sign: "#1c1917" },
  offline: { fill: "#7d828c", sign: "#fff" },
};

const colourBadge = (state, size) => {
  const { fill, sign } = BADGES[state];
  const [centre, radius, glyphs] =
    size > 20
      ? [24, 7.5, GLYPHS]
      : [23, 9, size > 16 ? MEDIUM_GLYPHS : SMALL_GLYPHS];
  return {
    centre,
    radius,
    svg: `<circle cx="${centre}" cy="${centre}" r="${radius}" fill="${fill}"/><g fill="${sign}" color="${sign}">${glyphs[state]}</g>`,
  };
};
// One colour only, so the sign is cut out of its badge.
const templateBadge = (state) => ({
  centre: 24,
  radius: 7.5,
  svg: `<mask id="badge"><rect width="32" height="32" fill="white"/><g fill="black" color="black">${GLYPHS[state]}</g></mask><circle cx="24" cy="24" r="7.5" mask="url(#badge)"/>`,
});

// Windows reads one size from a PNG on every screen, so it gets an ICO with a
// size per display scale. Linux only takes the largest PNG.
const LOOKS = [
  {
    drive: DRIVE,
    pausedOpacity: 1,
    badge: colourBadge,
    files: { ".ico": [16, 20, 24, 28, 32, 40, 48], ".png": [48] },
  },
  {
    drive: TEMPLATE_DRIVE,
    pausedOpacity: 0.5,
    badge: templateBadge,
    files: { "Template.png": [18], "Template@2x.png": [36] },
  },
];

const badged = (state, look, size) => {
  const { centre, radius, svg } = look.badge(state, size);
  const gap = radius + 2;
  // The square corner keeps a sliver of the drive from showing past the badge.
  return `<mask id="drive"><rect width="32" height="32" fill="white"/><circle cx="${centre}" cy="${centre}" r="${gap}" fill="black"/><path d="M${centre} ${centre - gap}h32v32h-32z" fill="black"/></mask>
  <g mask="url(#drive)" opacity="${state === "paused" ? look.pausedOpacity : 1}">${look.drive}</g>
  ${svg}`;
};

const svg = (state, look, size) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 32 32">${GLYPHS[state] ? badged(state, look, size) : look.drive}</svg>`;

// An ICO is a list of offsets followed by the PNGs.
const ico = (images) => {
  const head = Buffer.alloc(6 + 16 * images.length);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(images.length, 4);
  let offset = head.length;
  images.forEach(({ size, png }, index) => {
    const entry = 6 + 16 * index;
    head.writeUInt8(size, entry);
    head.writeUInt8(size, entry + 1);
    head.writeUInt16LE(1, entry + 4);
    head.writeUInt16LE(32, entry + 6);
    head.writeUInt32LE(png.length, entry + 8);
    head.writeUInt32LE(offset, entry + 12);
    offset += png.length;
  });
  return Buffer.concat([head, ...images.map(({ png }) => png)]);
};

const APP_ICON = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="-3 -7 42 42">
  <path d="M7 2h22l6 14H1z" fill="#3e424a"/>
  <rect x="1" y="13" width="34" height="14" rx="3.5" fill="#12161e" stroke="#2c3039"/>
  <rect x="23" y="19" width="7" height="1.8" rx=".9" fill="#4a90ff"/>
</svg>`;

void app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1024,
    height: 1024,
    frame: false,
    transparent: true,
  });
  const draw = async (picture, size) => {
    const html = `<html><body style="margin:0;background:transparent">${picture}</body></html>`;
    await win.loadURL(
      `data:text/html;charset=utf-8,${encodeURIComponent(html)}`,
    );
    // Offscreen windows hand over each frame through "paint".
    await new Promise((resolve) => setTimeout(resolve, 300));
    const image = await win.webContents.capturePage({
      x: 0,
      y: 0,
      width: size,
      height: size,
    });
    return image.toPNG();
  };
  const resources = path.join(__dirname, "../resources");
  for (const state of Object.keys(GLYPHS))
    for (const look of LOOKS)
      for (const [suffix, sizes] of Object.entries(look.files)) {
        const images = [];
        for (const size of sizes)
          images.push({ size, png: await draw(svg(state, look, size), size) });
        writeFileSync(
          path.join(resources, "tray", `${state}${suffix}`),
          suffix === ".ico" ? ico(images) : images[0].png,
        );
      }
  writeFileSync(path.join(resources, "icon.png"), await draw(APP_ICON, 1024));
  app.quit();
});
