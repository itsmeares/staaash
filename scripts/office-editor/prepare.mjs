// Builds the browser office editor that Staaash serves at /office-editor/:
// the editor files of one pinned commit of staaash-app/document, an
// unchanged copy of ranuts/document, plus ONLYOFFICE's newer PDF engine and
// Staaash's patches and frame script.
//
//   node scripts/office-editor/prepare.mjs [output directory]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

import { build } from "vite-plus";

const REPOSITORY = "https://github.com/staaash-app/document.git";
const COMMIT = "9cc553603ab26b72f9800b97fc960d2cdedfb9f6";
// ONLYOFFICE's own v9.3.0.140 PDF engine replaces ranuts's 9.3.0.133. Since
// that version the converter finds a PDF's embedded fonts by a hash that the
// older engine doesn't send, and saves the text with the wrong letters.
const ENGINE_REPOSITORY = "https://github.com/ONLYOFFICE/sdkjs.git";
const ENGINE_COMMIT = "33521f0ccfbf5f1ceb2a0e3db2b434d7c5bcd6ec";
const ENGINE_FILES = ["drawingfile.js", "drawingfile.wasm"];

const here = import.meta.dirname;
const root = path.resolve(here, "../..");
const out = path.resolve(
  process.argv[2] ?? path.join(root, "apps/web/office-editor"),
);
const cache = path.join(root, "node_modules/.cache/office-editor");
const source = path.join(cache, COMMIT);
const engine = path.join(cache, ENGINE_COMMIT);

// The build id names this exact output, so browsers can cache every file
// for good: a new commit, patch or bundled ranuts serves under a new path.
const buildId = createHash("sha256")
  .update(COMMIT)
  .update(
    JSON.parse(
      fs.readFileSync(
        path.join(root, "node_modules/ranuts/package.json"),
        "utf8",
      ),
    ).version,
  )
  .update(
    ["prepare.mjs", "frame.js", "stubs.cjs"]
      .map((name) => fs.readFileSync(path.join(here, name)))
      .join("\0"),
  )
  .digest("hex")
  .slice(0, 12);
const base = `/office-editor/${buildId}/`;

const fetchCommit = (repository, commit, target, paths) => {
  if (fs.existsSync(path.join(target, ".complete"))) return;
  const partial = `${target}.partial`;
  fs.rmSync(partial, { recursive: true, force: true });
  fs.mkdirSync(partial, { recursive: true });
  const git = (...args) =>
    execFileSync("git", args, { cwd: partial, stdio: "inherit" });
  git("init", "-q");
  git("remote", "add", "origin", repository);
  git("sparse-checkout", "set", "--no-cone", ...paths);
  git("fetch", "-q", "--depth", "1", "--filter=blob:none", "origin", commit);
  git("checkout", "-q", "FETCH_HEAD");
  fs.writeFileSync(path.join(partial, ".complete"), commit);
  fs.rmSync(target, { recursive: true, force: true });
  fs.renameSync(partial, target);
};

const APPS = [
  "documenteditor",
  "spreadsheeteditor",
  "presentationeditor",
  "pdfeditor",
];
const appFiles = (file) =>
  APPS.map((app) => `web-apps/apps/${app}/main/${file}`);
// Each patch names the exact text it replaces. If a new commit moves it, the
// build stops instead of shipping an editor that breaks in a quiet way.
const PATCHES = [
  {
    why: "Paste reads a helper frame back, which a locked page may not do.",
    files: ["word", "cell", "slide"].map((app) => `sdkjs/${app}/sdk-all.js`),
    find: /var (\w)=a\.frames\[this\.CommonIframeId\];/,
    to: "var $1=window.__stPaste();",
  },
  {
    why: "Print loads the PDF into a hidden frame, which a locked page may not do.",
    files: appFiles("app.js"),
    find: "document.body.appendChild(this.iframePrint),this.iframePrint.onload=",
    to: "this.iframePrint.onload=",
  },
  {
    why: "The Staaash page prints the PDF instead.",
    files: appFiles("app.js"),
    find: "t&&(this.iframePrint.src=t)",
    to: "t&&window.__stPrint(t)",
  },
  {
    why: "ranuts hides the ONLYOFFICE logo and name in About; show them again.",
    files: appFiles("index.html"),
    find: "#header-logo, .brand-logo, .asc-about-office, #id-about-company-logo { display: none !important; }",
    to: "#header-logo, .brand-logo { display: none !important; }",
  },
  {
    why: "The same, for the version line under the logo.",
    files: appFiles("index.html"),
    find: "#id-about-licensor-logo .asc-about-version:not(#id-about-licensor-version-name) { display: none !important; }",
    to: "",
  },
  {
    why: "Opening a PDF from bytes drops its lock, so form fields move instead of taking text.",
    files: ["web-apps/apps/pdfeditor/main/app.js"],
    find: ";this.api.loadDocumentData(e),this.api.asyncServerIdEndLoaded()",
    to: ";const lock=this.api.restrictions;this.api.loadDocumentData(e),this.api.asc_setRestriction(lock),this.api.asyncServerIdEndLoaded()",
  },
  {
    // Only a Word setting uses that width.
    why: "Typing a space in a PDF loads 29 MB of Chinese and Korean fonts to measure it for those languages.",
    files: ["sdkjs/word/sdk-all.js"],
    find: "q=e(n.Name,n.Style);h.SetGrapheme(this.MaskSymbol",
    to: "q=Asc.editor.isPdfEditor()?0:e(n.Name,n.Style);h.SetGrapheme(this.MaskSymbol",
  },
  {
    why: "A form field drops the letters typed while a fallback font loads, for a € say. Wait only for its own font.",
    files: ["sdkjs/word/sdk-all.js"],
    find: /(checkFieldFont=function\(u,w\)\{)([^}]*\}[\s\S]{0,900}?)if\(!y\.length\)return!0;var A=this;this\.fontLoader\.LoadFonts\(x,function\(\)\{A\.loadedFonts=A\.loadedFonts\.concat\(y\);w&&w\(\)\}\);return!1\}/,
    to: "$1const field=u;$2if(!y.length)return!0;const A=this,own=z[0];if(y.includes(own)){this.fontLoader.LoadFonts({[own]:!0},function(){A.loadedFonts.push(own);w&&w()});return!1}const asked=this.askedFonts??=new Set,fields=this.fontFields??=new Set;fields.add(field);if(y.some(f=>!asked.has(f))){y.forEach(f=>asked.add(f));this.fontLoader.LoadFonts(x,function(){A.loadedFonts=A.loadedFonts.concat(y);fields.forEach(f=>{f.SetNeedRecalc(!0);f.AddToRedraw()})})}return!0}",
  },
  {
    // ONLYOFFICE 10 rewrote the letter lookup. Try the button again there.
    // Only its look is disabled: a locked button shows no hint.
    why: "Edit Text in a PDF saves wrong letters in fonts that join fi, and turns thin table borders into grey boxes.",
    files: ["web-apps/apps/pdfeditor/main/app.js"],
    find: 'cls:"btn-toolbar x-huge icon-top",style:"min-width: 45px;",iconCls:"toolbar__icon btn-big-magic-wand",lock:[i.pageDeleted,i.pageEditText,i.lostConnect,i.disableOnStart]',
    to: 'cls:"btn-toolbar x-huge icon-top disabled",style:"min-width: 45px;",iconCls:"toolbar__icon btn-big-magic-wand",lock:[]',
  },
  {
    why: "The grey Edit Text button says why it is off.",
    files: ["web-apps/apps/pdfeditor/main/app.js"],
    find: "this.btnEditText.updateHint(this.tipRecognize)",
    to: `this.btnEditText.updateHint("<b>Edit Text is off for now</b><br>It's turned off on purpose, because saving could change letters in your PDF without you noticing. It will come back once that's fixed. To add new text, use Text Box.",!0),this.btnEditText.cmpEl.attr("aria-disabled",!0)`,
  },
  {
    // A press closes the hint, and a tap is the only way to it on a phone.
    why: "Pressing the grey Edit Text button only shows why it is off.",
    files: ["web-apps/apps/pdfeditor/main/app.js"],
    find: 'onEditTextClick:function(){this.api&&this.api.asc_EditPage(),Common.NotificationCenter.trigger("edit:complete",this.toolbar)}',
    to: 'onEditTextClick:function(){const hint=this.toolbar.btnEditText.btnEl.data("bs.tooltip");hint&&(hint.dontShow=void 0,hint.show(hint.targetXY))}',
  },
  {
    why: "The bar over selected text leaves Edit Text out.",
    files: ["sdkjs/word/sdk-all.js"],
    find: "w.asc_putEditLock(u.IsEditPageLock()||u.IsRecognized())",
    to: "w.asc_putEditLock(!0)",
  },
  {
    // A failed or dropped download already rejects at once.
    why: "ranuts gives the 10 MB converter a minute to load, which runs out below about 170 KB/s.",
    files: ["sdkjs/common/wasm/x2t/x2t_helper.js"],
    find: "this.INIT_TIMEOUT = 60000;",
    to: "this.INIT_TIMEOUT = 600000;",
  },
];
// Patches to ranuts's frame code, applied while bundling it.
const SOURCE_PATCHES = [
  {
    why: "ranuts serves the editor at the site root; Staaash serves it under its build path.",
    file: "lib/onlyoffice/guards/x2t-worker.ts",
    find: "const WORKER_URL = '/sdkjs/common/wasm/x2t/x2t.worker.js';",
    to: "const WORKER_URL = location.pathname.replace(/^(\\/office-editor\\/[^/]+\\/).*$/, '$1') + 'sdkjs/common/wasm/x2t/x2t.worker.js';",
  },
  {
    why: "A converter that crashed or didn't load fails or hangs on every later save. The next one starts a new converter.",
    file: "lib/onlyoffice/guards/x2t-worker.ts",
    find: "else pending.reject(new Error(data.error || 'X2T worker conversion failed'));",
    to: "else {\n        pending.reject(new Error(data.error || 'X2T worker conversion failed'));\n        if (this.pending.size === 0) this.terminate();\n      }",
  },
  {
    // The editor never fetches the template, and the locked frame couldn't.
    why: "A Word file made from a template links to that .dotx on the author's disk.",
    file: "packages/converter/src/docx-admission.ts",
    find: "if (/\\/relationships\\/hyperlink$/i.test(relType)) continue;",
    to: "if (/\\/relationships\\/(hyperlink|attachedTemplate)$/i.test(relType)) continue;",
  },
];

const replaceOnce = (text, find, to, where) => {
  const hits =
    typeof find === "string"
      ? text.split(find).length - 1
      : (text.match(new RegExp(find, "g")) ?? []).length;
  if (hits !== 1)
    throw new Error(`Patch target found ${hits} times in ${where}.`);
  return text.replace(find, to);
};

const COMPRESS = new Set([".js", ".css", ".html", ".json", ".svg", ".txt"]);

const walk = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });

const copyEditorFiles = (files) => {
  for (const dir of ["sdkjs", "web-apps", "fonts"])
    fs.cpSync(path.join(source, "public", dir), path.join(files, dir), {
      recursive: true,
      // Only the source editor uses Monaco, and Staaash never opens it.
      filter: (from) => !from.includes(`${path.sep}vendor${path.sep}monaco`),
    });
  for (const name of ["LICENSE", "NOTICE"])
    fs.copyFileSync(path.join(source, name), path.join(files, name));
  for (const name of ENGINE_FILES)
    fs.copyFileSync(
      path.join(engine, "pdf/src/engine", name),
      path.join(files, "sdkjs/pdf/src/engine", name),
    );
  fs.appendFileSync(
    path.join(files, "NOTICE"),
    `\nStaaash ships ${ENGINE_FILES.join(" and ")} under sdkjs/pdf/src/engine/\nfrom version 9.3.0.140: ${ENGINE_REPOSITORY}\ncommit ${ENGINE_COMMIT}\n`,
  );
};

const applyPatches = (files) => {
  for (const patch of PATCHES)
    for (const file of patch.files) {
      const full = path.join(files, file);
      fs.writeFileSync(
        full,
        replaceOnce(fs.readFileSync(full, "utf8"), patch.find, patch.to, file),
      );
    }
};

// Chrome decodes Brotli only over HTTPS, and many drives run on plain HTTP.
// The server sends this file as gzip.
const regzipConverter = (files) => {
  const wasm = path.join(files, "sdkjs/common/wasm/x2t/x2t.wasm.br");
  const module = zlib.brotliDecompressSync(fs.readFileSync(wasm));
  if (!module.subarray(0, 4).equals(Buffer.from([0, 97, 115, 109])))
    throw new Error("The converter is not a WebAssembly module.");
  fs.writeFileSync(wasm, zlib.gzipSync(module, { level: 9 }));
};

const addFrameScript = (files) => {
  for (const file of walk(files).filter((name) => name.endsWith(".html"))) {
    const html = fs.readFileSync(file, "utf8");
    if (!/<head[^>]*>/i.test(html))
      throw new Error(`No <head> in ${path.relative(files, file)}.`);
    fs.writeFileSync(
      file,
      html.replace(
        /<head[^>]*>/i,
        (head) => `${head}<script src="${base}staaash-frame.js"></script>`,
      ),
    );
  }
};

const bundleFrame = async (files) => {
  const stubs = path.join(here, "stubs.cjs");
  const applied = new Set();
  await build({
    configFile: false,
    logLevel: "warn",
    resolve: {
      alias: [
        { find: /^@g\//, replacement: `${source}/lib/onlyoffice/` },
        { find: /^@conv\//, replacement: `${source}/packages/converter/src/` },
        { find: /^@ranuts\/(shared|converter)(\/.*)?$/, replacement: stubs },
        { find: /^(ranui|pdf-lib)(\/.*)?$/, replacement: stubs },
      ],
    },
    plugins: [
      {
        name: "staaash-source-patches",
        enforce: "pre",
        transform(code, id) {
          let patched;
          for (const patch of SOURCE_PATCHES) {
            if (!id.endsWith(patch.file)) continue;
            applied.add(patch);
            patched = replaceOnce(
              patched ?? code,
              patch.find,
              patch.to,
              patch.file,
            );
          }
          return patched;
        },
      },
    ],
    build: {
      outDir: files,
      emptyOutDir: false,
      target: "es2020",
      lib: {
        entry: path.join(here, "frame.js"),
        formats: ["iife"],
        name: "staaashFrame",
        fileName: () => "staaash-frame.js",
      },
    },
  });
  for (const patch of SOURCE_PATCHES)
    if (!applied.has(patch))
      throw new Error(`The frame no longer includes ${patch.file}.`);
};

const compress = (files) => {
  for (const file of walk(files))
    if (COMPRESS.has(path.extname(file)))
      fs.writeFileSync(
        `${file}.gz`,
        zlib.gzipSync(fs.readFileSync(file), { level: 9 }),
      );
};

const stamp = path.join(out, "BUILD");
if (!fs.existsSync(stamp) || fs.readFileSync(stamp, "utf8") !== buildId) {
  fetchCommit(REPOSITORY, COMMIT, source, [
    "/public/sdkjs/",
    "/public/web-apps/",
    "/public/fonts/",
    "/lib/",
    "/packages/converter/src/",
    "/LICENSE",
    "/NOTICE",
  ]);
  fetchCommit(
    ENGINE_REPOSITORY,
    ENGINE_COMMIT,
    engine,
    ENGINE_FILES.map((name) => `/pdf/src/engine/${name}`),
  );
  const files = `${out}.partial`;
  fs.rmSync(files, { recursive: true, force: true });
  copyEditorFiles(files);
  applyPatches(files);
  regzipConverter(files);
  addFrameScript(files);
  await bundleFrame(files);
  compress(files);
  fs.writeFileSync(path.join(files, "BUILD"), buildId);
  fs.rmSync(out, { recursive: true, force: true });
  fs.renameSync(files, out);
}
console.log(`Office editor ${buildId} is ready in ${out}.`);
