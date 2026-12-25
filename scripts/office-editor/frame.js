// Runs first in every editor page, inside the locked frame. Talks to the
// Staaash page only by postMessage. Nothing here can reach the drive.
import { canonicalizeOleStreamNames } from "@conv/ole-canonicalize";
import { repairPptSlidePersistIds } from "@conv/ole-ppt-persist";
import { repairLegacyWordFib } from "@conv/ole-word-fib";
import { preprocessDocx } from "@conv/docx-zip";
import { validateDocxAdmission } from "@conv/docx-admission";
import { installBadImageUrlGuard } from "@g/guards/bad-image-url";
import { installCanvasLossGuard } from "@g/guards/canvas-loss";
import { installCommentSelectionGuard } from "@g/guards/comment-selection";
import { installFetchFontsGuard } from "@g/guards/fetch-fonts";
import { installFontLoadAcceleration } from "@g/guards/font-loading";
import { installHintFallbackGuard } from "@g/guards/hint-fallback";
import { installServerlessImagePipeline } from "@g/guards/image-pipeline";
import { installLongActionLeakGuard } from "@g/guards/long-action";
import { installSeriesSettingsGuard } from "@g/guards/series-settings";
import { shadowSharedWorker } from "@g/guards/shared-worker";
import { installUnloadPagehide } from "@g/guards/unload-pagehide";
import { releaseWasmBinary } from "@g/guards/wasm-binary-release";
import { installX2tWorkerProxy } from "@g/guards/x2t-worker";
import { installOpenFailureGuard } from "@g/open-failure";
import { sanitizeEmbeddedPngs } from "ranuts/utils";

const w = window;
const host = window.parent;
const post = (message, transfer = []) =>
  host.postMessage(message, "*", transfer);
const report = (message) =>
  post({ staaash: "error", message: String(message).slice(0, 300) });

// An opaque origin has no cookies, storage or service worker. The editor
// touches all three while booting, so give it in-memory stand-ins.
const memory = () => {
  const items = new Map();
  return {
    getItem: (key) => (items.has(key) ? items.get(key) : null),
    setItem: (key, value) => void items.set(key, String(value)),
    removeItem: (key) => void items.delete(key),
    clear: () => items.clear(),
    key: (index) => [...items.keys()][index] ?? null,
    get length() {
      return items.size;
    },
  };
};
let jar = "";
Object.defineProperty(Document.prototype, "cookie", {
  configurable: true,
  get: () => jar,
  set: (value) => {
    jar = String(value).split(";")[0];
  },
});
for (const name of ["localStorage", "sessionStorage"]) {
  try {
    void w[name].length;
  } catch {
    Object.defineProperty(w, name, { configurable: true, value: memory() });
  }
}
try {
  void navigator.serviceWorker;
} catch {
  Object.defineProperty(Navigator.prototype, "serviceWorker", {
    configurable: true,
    value: undefined,
  });
}
w.OO_FILE_STREAM_ONLY = true;

// The document never travels as a drive URL. The page sends its bytes, this
// script checks and repairs them, and the editor reads them from this path.
// The page names it under any build path, so it needs no build id.
const isDoc = (url) => /^\/office-editor\/[^/]+\/__doc\//.test(url.pathname);
let doc = new Promise(() => {});

async function prepare(name, bytes, editing) {
  const ext = name.split(".").pop().toLowerCase();
  let raw = new Uint8Array(bytes);
  if (ext === "xls") return canonicalizeOleStreamNames(raw).buffer;
  if (ext === "doc" || ext === "ppt") {
    raw = canonicalizeOleStreamNames(raw);
    raw =
      ext === "doc" ? repairLegacyWordFib(raw) : repairPptSlidePersistIds(raw);
    return sanitizeEmbeddedPngs(raw).buffer;
  }
  if (ext === "docx") {
    await validateDocxAdmission(raw);
    const ready = await preprocessDocx(raw);
    // The repair drops furigana and flattens deep tables; saving would write
    // that loss into the file.
    if (editing && ready !== raw)
      throw new Error("The editor would drop parts of this file.");
    return ready.buffer;
  }
  return bytes;
}

// Chrome never caches what an opaque frame downloads, so editor files come
// through the Staaash page, which has a normal cache.
let seq = 0;
const waiting = new Map();
const relayable = (value) => {
  try {
    const url = new URL(value, location.href);
    return (
      url.host === location.host && url.pathname.startsWith("/office-editor/")
    );
  } catch {
    return false;
  }
};
const ask = (url) => {
  if (isDoc(new URL(url)))
    return doc.then((buf) => ({
      buf: buf.slice(0),
      status: 200,
      type: "application/octet-stream",
    }));
  return new Promise((resolve) => {
    const id = ++seq;
    waiting.set(id, resolve);
    post({ staaash: "relay", id, url });
  });
};

const nativeFetch = window.fetch;
window.fetch = function (input, init) {
  const url =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  const method = (init?.method ?? input.method ?? "GET").toUpperCase();
  if (method !== "GET" || !relayable(url))
    return nativeFetch.call(this, input, init);
  return ask(new URL(url, location.href).href).then(
    (reply) =>
      new Response(reply.buf, {
        status: reply.status,
        headers: { "content-type": reply.type },
      }),
  );
};

const xhr = XMLHttpRequest.prototype;
const xhrOpen = xhr.open;
const xhrSend = xhr.send;
xhr.open = function (method, url, async) {
  this.__relay =
    method.toUpperCase() === "GET" && async !== false && relayable(String(url))
      ? new URL(String(url), location.href).href
      : null;
  return xhrOpen.apply(this, arguments);
};
xhr.send = function () {
  if (!this.__relay) return xhrSend.apply(this, arguments);
  const request = this;
  void ask(request.__relay).then((reply) => {
    const kind = request.responseType;
    let body = reply.buf;
    let text = null;
    if (kind === "" || kind === "text")
      body = text = new TextDecoder().decode(reply.buf);
    else if (kind === "json")
      body = JSON.parse(new TextDecoder().decode(reply.buf));
    else if (kind === "blob") body = new Blob([reply.buf]);
    const define = (key, value) =>
      Object.defineProperty(request, key, {
        configurable: true,
        get: () => value,
      });
    define("readyState", 4);
    define("status", reply.status);
    define("statusText", reply.status === 200 ? "OK" : "");
    define("response", body);
    if (text !== null) define("responseText", text);
    define("responseURL", request.__relay);
    const size = reply.buf.byteLength;
    request.dispatchEvent(new Event("readystatechange"));
    request.dispatchEvent(
      new ProgressEvent("load", { loaded: size, total: size }),
    );
    request.dispatchEvent(new ProgressEvent("loadend"));
  });
};

// A worker from a URL is refused in an opaque frame. Start it from a blob
// that fixes its base URL and sends its downloads through this frame.
const NativeWorker = window.Worker;
w.Worker = function (url, options) {
  const base = new URL(String(url), location.href).href;
  // Chromium throws for a URL worker here; WebKit starts it and then fails
  // with an error event. So only blob and data workers start natively.
  if (/^(blob|data):/.test(base)) return new NativeWorker(url, options);
  const prelude = `const base=${JSON.stringify(base)},HOST=${JSON.stringify(location.host)};let port,seq=0;const w=new Map(),q=[];
self.addEventListener("message",e=>{if(e.data&&e.data.__relayPort){e.stopImmediatePropagation();port=e.data.__relayPort;port.onmessage=m=>{const f=w.get(m.data.id);w.delete(m.data.id);f(m.data)};q.splice(0).forEach(f=>f())}});
try{Object.defineProperty(self,"location",{configurable:true,value:new URL(base)})}catch(e){}
const O=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u,...r){return O.call(this,m,new URL(u,base).href,...r)};
const F=self.fetch;self.fetch=function(i,o){const u=typeof i==="string"?i:(i instanceof URL?i.href:i.url);const abs=new URL(u,base).href;
if((o&&o.method&&o.method.toUpperCase()!=="GET")||new URL(abs).host!==HOST||!new URL(abs).pathname.startsWith("/office-editor/"))return F.call(self,typeof i==="string"?abs:i,o);
return new Promise(res=>{const go=()=>{const id=++seq;w.set(id,res);port.postMessage({id,url:abs})};port?go():q.push(go)}).then(r=>new Response(r.buf,{status:r.status,headers:{"content-type":r.type||""}}))};
self.importScripts=(...l)=>{for(const u of l){const a=new URL(u,base).href,x=new XMLHttpRequest();x.open("GET",a,false);x.send();(0,eval)(x.responseText+"\\n//# sourceURL="+a)}};
self.importScripts(base);`;
  const worker = new NativeWorker(
    URL.createObjectURL(new Blob([prelude], { type: "text/javascript" })),
    options,
  );
  const channel = new MessageChannel();
  channel.port1.onmessage = (event) =>
    void ask(event.data.url).then((reply) =>
      channel.port1.postMessage({ id: event.data.id, ...reply }, [reply.buf]),
    );
  worker.postMessage({ __relayPort: channel.port2 }, [channel.port2]);
  return worker;
};

// The paste path writes into a helper frame, which a locked page may not
// read back. The build swaps it for a detached, cleaned copy in this page.
w.__stPaste = () => {
  if (w.__pd) return w.__pd;
  const holder = document.createElement("div");
  holder.style.cssText = "position:absolute;left:-20000px;top:0;width:10000px";
  document.body.appendChild(holder);
  const root = holder.attachShadow({ mode: "open" });
  const body = document.createElement("div");
  root.appendChild(body);
  w.__pd = {
    document: {
      body,
      open() {},
      close() {},
      getElementsByTagName: (tag) => root.querySelectorAll(tag),
      write(html) {
        const parsed = new DOMParser().parseFromString(html, "text/html");
        parsed
          .querySelectorAll("script,iframe,object,embed,link,meta,base")
          .forEach((element) => element.remove());
        parsed.querySelectorAll("*").forEach((element) => {
          for (const attribute of Array.from(element.attributes))
            if (attribute.name.startsWith("on"))
              element.removeAttribute(attribute.name);
        });
        root.replaceChildren(...parsed.querySelectorAll("style"), body);
        body.replaceChildren(...parsed.body.childNodes);
      },
    },
  };
  return w.__pd;
};

// Print: the editor made a PDF of the document. The Staaash page prints it.
w.__stPrint = (url) => {
  void nativeFetch(url)
    .then((response) => response.arrayBuffer())
    .then((bytes) => post({ staaash: "print", bytes }, [bytes]));
};

// Saving: the editor's own Save button and Ctrl+S ask the page, and the page
// decides. The page's save command turns the document into bytes, which the
// converter posts to the page.
const FORMAT = {
  docx: 65,
  odt: 67,
  xlsx: 257,
  ods: 259,
  pptx: 129,
  odp: 131,
  pdf: 513,
};
// The history point at the moment of saving. Once the page stored the bytes,
// the editor is told it is clean, unless the user kept typing meanwhile.
let point = null;
function capturePoint() {
  const history = w.AscCommon?.History;
  if (
    !history ||
    typeof history.Index !== "number" ||
    !Array.isArray(history.Points)
  )
    return null;
  const head = history.Points[history.Index];
  return {
    history,
    index: history.Index,
    head,
    items: Array.isArray(head?.Items) ? [...head.Items] : null,
  };
}
/** False when edits came in after the saved export, so they still need a save. */
function commitPoint() {
  const api = w.Asc?.editor;
  const saved = point;
  point = null;
  // Text typed in a PDF field since is not in the history yet.
  if (hasOpenPdfText()) return false;
  // Without a history to compare, keep the editor's own state and trust the save.
  if (!saved || !api) return true;
  const { history } = saved;
  if (
    history.Index !== saved.index ||
    history.Points?.[saved.index] !== saved.head
  )
    return false;
  const items = saved.head?.Items;
  if (
    saved.items &&
    (!Array.isArray(items) ||
      items.length !== saved.items.length ||
      items.some((item, index) => item !== saved.items[index]))
  )
    return false;
  history.Reset_SavedIndex?.(true);
  api.CheckChangedDocument?.();
  return true;
}
const pdfDoc = () =>
  w.Asc?.editor?.isPdfEditor?.() ? w.Asc.editor.getPDFDoc() : null;
const isTyping = (active) =>
  !!(active?.IsForm?.() ? active.IsInForm() : active?.IsInTextBox?.());
/** True while a PDF form field or text box holds text the document lacks. */
function hasOpenPdfText() {
  const doc = pdfDoc();
  const active = doc?.GetActiveObject();
  if (!isTyping(active)) return false;
  return active.IsForm?.()
    ? active.IsNeedCommit()
    : doc.LocalHistory.Can_Undo();
}
/**
 * An export closes the PDF field or text box being typed in, and what is typed
 * next is lost. Close it first, so its text is saved, and return how to go back.
 */
function leavePdfText() {
  const doc = pdfDoc();
  const active = doc?.GetActiveObject();
  if (!active) return () => {};
  const typing = isTyping(active);
  const selection = doc.GetSelectionState();
  doc.BlurActiveObject();
  return () => {
    doc.SetSelectionState(selection);
    if (!typing) return;
    if (active.IsForm?.()) {
      active.SetInForm(true);
      // Undo inside a field has a history of its own.
      doc.SetLocalHistory();
    } else active.SetInTextBox?.(true);
    doc.GetDrawingDocument().TargetStart();
  };
}
function save(ext) {
  const api = w.Asc?.editor;
  if (
    !api?.isLoadFullApi ||
    !api.isDocumentLoadComplete ||
    api.isLongAction?.()
  ) {
    setTimeout(() => save(ext), 300);
    return;
  }
  const goBack = leavePdfText();
  point = capturePoint();
  try {
    api.asc_DownloadAs(new w.Asc.asc_CDownloadOptions(FORMAT[ext]));
  } catch (error) {
    point = null;
    post({ staaash: "save-failed", message: String(error).slice(0, 300) });
  }
  goBack();
}
// Text typed in a spreadsheet cell or a PDF field is not in the document
// until it closes, so the page hears about an open one and asks to commit it
// before leaving, saving or downloading.
let cellOpen = false;
const isCellOpen = () =>
  !!w.Asc?.editor?.wb?.getCellEditMode?.() || hasOpenPdfText();
setInterval(() => {
  const open = isCellOpen();
  if (open === cellOpen) return;
  cellOpen = open;
  post({ staaash: "cell", open });
}, 250);
function commitCell() {
  const api = w.Asc?.editor;
  let dirty = true;
  // The page waits for this answer, so an error must not keep it back.
  try {
    // A half-typed formula refuses to close and stays open.
    if (hasOpenPdfText()) pdfDoc().BlurActiveObject();
    else if (isCellOpen()) api.asc_closeCellEditor?.(false);
    // The editor reports an edit a moment late; the page needs to know now.
    api.CheckChangedDocument?.();
    dirty = !!api.isDocumentModified?.();
  } catch (error) {
    console.error(error);
  }
  cellOpen = isCellOpen();
  post({ staaash: "cell", open: cellOpen, committed: true, dirty });
}
function patchSaveButton() {
  const api = w.Asc?.editor;
  if (!api || typeof api.asc_Save !== "function" || w.__staaashSave) return;
  w.__staaashSave = true;
  api.autoSaveGap = api.autoSaveGapFast = api.autoSaveGapRealTime = 0;
  api.asc_setAutoSaveGap = function () {
    this.autoSaveGap = 0;
  };
  const original = api.asc_Save;
  api.asc_Save = function (isAutoSave, ...rest) {
    if (isAutoSave) return original.call(this, isAutoSave, ...rest);
    post({ staaash: "save-request" });
    return true;
  };
}

// The first € or other symbol from another font makes the editor load that
// font, and it ignores the keyboard meanwhile. Text typed then goes into the
// editor's text box, where input methods put theirs, and is read from there
// once the font is in. Enter, arrows and the like wait, with all that follows.
function keepKeysWhileFontsLoad() {
  if (w.__staaashKeys) return;
  const {
    CTextInput,
    g_font_loader: fonts,
    AscBrowser,
    getAltGr,
  } = w.AscCommon;
  const input = CTextInput.prototype;
  const { onKeyDown, onInput } = input;
  w.__staaashKeys = true;
  const keys = [];
  let waiting = false;
  let composing = false;
  // The last key the editor got. It sends one like Ctrl+Shift+- through
  // here again once its font is in, ahead of the keys that waited for it.
  let given = null;
  const isText = (event) =>
    [...event.key].length === 1 &&
    (getAltGr(event) ||
      !(
        event.ctrlKey ||
        event.metaKey ||
        (event.altKey && !AscBrowser.isMacOs)
      ));
  const wait = (area) => {
    waiting = true;
    setTimeout(replay, 20, area);
  };
  const replay = (area) => {
    if (composing || area.Api.isLongAction()) return wait(area);
    // Off first: an editor error in here must not leave the keyboard dead.
    waiting = false;
    const batch = keys.splice(0);
    // The editor reads the box itself only if the box started the load.
    if (area.getAreaValue() !== area.Text) area.addText("");
    // A symbol can need one more font.
    while (batch.length && !area.Api.isLongAction()) {
      const event = batch.shift();
      if (!event.key) {
        area.addText(event.data);
        continue;
      }
      let handled = false;
      event.preventDefault = () => {
        handled = true;
      };
      given = event;
      if (onKeyDown.call(area, event) === false) handled = true;
      if (!handled && isText(event)) area.addText(event.key);
      area.onKeyUp(event);
    }
    if (batch.length) {
      keys.push(...batch);
      wait(area);
    }
  };
  input.onKeyDown = function (event) {
    if (
      event === given ||
      (!waiting && !(this.Api.isLongAction() && fonts.isWorking()))
    ) {
      given = event;
      return onKeyDown.call(this, event);
    }
    if (!waiting) wait(this);
    // An input method (229) puts its text in the box by itself.
    if (event.keyCode !== 229) {
      if (!keys.length && isText(event))
        this.setAreaValue(this.getAreaValue() + event.key);
      else keys.push(event);
    }
    w.AscCommon.stopEvent(event);
    return false;
  };
  // Text from an input method after a waiting Enter has to wait behind it.
  input.onInput = function (event) {
    // The editor also calls this itself, with a plain object, to read the box.
    if (!keys.length || !(event instanceof Event))
      return onInput.call(this, event);
    composing = /^composition(start|update)$/.test(event.type);
    if (event.type === "input") {
      composing = event.isComposing;
      // Compositions are taken at their end.
      if (composing || event.inputType === "insertCompositionText") return;
    }
    const value = this.getAreaValue();
    if (composing || !event.data || !value.endsWith(event.data)) return;
    this.setAreaValue(value.slice(0, -event.data.length));
    keys.push(event);
  };
}

addEventListener("message", (event) => {
  if (event.source !== host || !event.data || typeof event.data !== "object")
    return;
  const data = event.data;
  if (data.staaash === "relay") {
    const done = waiting.get(data.id);
    waiting.delete(data.id);
    done?.({ buf: data.buf, status: data.status, type: data.type });
  } else if (data.staaash === "doc") {
    doc = prepare(data.name, data.bytes, data.editing === true);
    doc.catch((error) =>
      post({ staaash: "refused", message: String(error?.message ?? error) }),
    );
  } else if (data.staaash === "save") {
    save(data.ext);
  } else if (data.staaash === "saved") {
    post({ staaash: "committed", clean: commitPoint() });
  } else if (data.staaash === "commit") {
    commitCell();
  }
});
addEventListener("error", (event) => report(event.message));
addEventListener("securitypolicyviolation", (event) => {
  report(`blocked ${event.violatedDirective} ${event.blockedURI}`);
  // An editor script or style sent elsewhere, as a login proxy in front of
  // the drive does, means the editor will never open.
  if (
    !w.Asc?.editor?.isDocumentLoadComplete &&
    /^(script|style)-src/.test(event.effectiveDirective)
  )
    post({ staaash: "refused", message: "The editor's files were blocked." });
});

// The editor leaves a failed open on its loading box forever, so tell the
// Staaash page the file could not be opened.
function reportOpenFailure(win) {
  const x2t = win.AscCommon?.x2t;
  if (!x2t?.__ooWorkerProxied || x2t.__stOpenWatched) return;
  x2t.__stOpenWatched = true;
  const convert = x2t.convertToBin;
  x2t.convertToBin = (...args) =>
    convert(...args).catch((error) => {
      post({
        staaash: "refused",
        message: String(error?.message ?? error).slice(0, 300),
      });
      throw error;
    });
}

// Phones: ranuts's compact layout (lib/onlyoffice/viewport.ts and the media
// query from guards/chrome.ts), run inside the frame. The desktop editor's
// rulers, slide thumbnails, notes and right panel leave a phone a ~190 px
// strip, so fold them while the screen is phone-sized and fit the width.
const COMPACT_MAX = 600;
const compactStyle = document.createElement("style");
compactStyle.textContent = `@media (max-width: ${COMPACT_MAX}px), (pointer: coarse) and (max-height: ${COMPACT_MAX}px) { [data-layout-name="rightMenu"] { display: none !important; } }`;
document.documentElement.appendChild(compactStyle);
const isCompact = () =>
  innerWidth > 0 &&
  (innerWidth <= COMPACT_MAX ||
    (matchMedia("(pointer: coarse)").matches &&
      Math.min(innerWidth, innerHeight) <= COMPACT_MAX));
const isSlide = location.pathname.includes("/presentationeditor/");
let compactApplied = null;
const folded = { thumbnails: false, notes: false, rulers: false };
function syncCompactLayout(force = false) {
  const api = w.Asc?.editor;
  if (!api) return;
  const compact = isCompact();
  if (!force && compact === compactApplied) return;
  const crossed = compact !== compactApplied;
  compactApplied = compact;
  try {
    if (isSlide && typeof api.ShowThumbnails === "function") {
      const thumbs = document.querySelector("#id_thumbnails");
      if (
        compact &&
        !folded.thumbnails &&
        thumbs &&
        thumbs.getBoundingClientRect().width > 0
      ) {
        api.ShowThumbnails(false);
        folded.thumbnails = true;
      } else if (!compact && folded.thumbnails) {
        api.ShowThumbnails(true);
        folded.thumbnails = false;
      }
    }
    if (isSlide && typeof api.asc_ShowNotes === "function") {
      if (compact && !folded.notes && api.getIsNotesShow?.() !== false) {
        api.asc_ShowNotes(false);
        folded.notes = true;
      } else if (!compact && folded.notes) {
        api.asc_ShowNotes(true);
        folded.notes = false;
      }
    }
    if (typeof api.asc_SetViewRulers === "function") {
      if (compact && !folded.rulers && api.asc_GetViewRulers?.() !== false) {
        api.asc_SetViewRulers(false);
        folded.rulers = true;
      } else if (!compact && folded.rulers) {
        api.asc_SetViewRulers(true);
        folded.rulers = false;
      }
    }
    if (!crossed) return;
    setTimeout(() => {
      if (typeof api.WordControl?.OnResize === "function")
        api.WordControl.OnResize();
      else if (typeof api.asc_Resize === "function") api.asc_Resize();
      if (compact && typeof api.zoomFitToWidth === "function")
        api.zoomFitToWidth();
    }, 100);
  } catch (error) {
    report(`compact layout: ${String(error)}`);
  }
}
// Only crossings act: phones fire resize on every URL-bar slide.
let resizeTimer = 0;
const followViewport = () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => syncCompactLayout(), 200);
};
const waitForDocument = setInterval(() => {
  if (!w.Asc?.editor?.isDocumentLoadComplete) return;
  clearInterval(waitForDocument);
  syncCompactLayout(true);
  addEventListener("resize", followViewport);
  addEventListener("orientationchange", followViewport);
}, 200);

// ranuts's fixes for editor bugs. Each one waits for the editor part it
// patches, so keep trying while the editor boots.
for (const guard of [
  installOpenFailureGuard,
  shadowSharedWorker,
  installUnloadPagehide,
]) {
  try {
    guard(w);
  } catch (error) {
    report(`${guard.name}: ${String(error)}`);
  }
}
const later = [
  installFetchFontsGuard,
  installServerlessImagePipeline,
  installLongActionLeakGuard,
  installSeriesSettingsGuard,
  installFontLoadAcceleration,
  installCommentSelectionGuard,
  installCanvasLossGuard,
  installHintFallbackGuard,
  installBadImageUrlGuard,
  installX2tWorkerProxy,
  reportOpenFailure,
  releaseWasmBinary,
  patchSaveButton,
  keepKeysWhileFontsLoad,
];
let openedAt = 0;
const timer = setInterval(() => {
  for (const guard of later) {
    try {
      guard(w, document);
    } catch {
      // The editor part this guard patches has not loaded yet.
    }
  }
  // A slow link can take minutes to load the editor, so the grace period starts once the document is open and Save is routed.
  if (!w.__staaashSave || !w.Asc?.editor?.isDocumentLoadComplete) return;
  openedAt ||= Date.now();
  if (Date.now() - openedAt > 30_000) clearInterval(timer);
}, 100);
