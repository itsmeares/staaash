import { strFromU8, unzipSync, type UnzipFileInfo } from "fflate";

/**
 * Readers for 3D print files, shared by the web viewer and the worker that
 * draws card pictures. Plain TypeScript without a DOM, so both can run them
 * off the main thread.
 */

/** Triangles placed where the file puts them, in `ModelScene.unit`. */
export type ModelMesh = {
  positions: Float32Array;
  /** Three per triangle; null means each three positions are a triangle. */
  indices: Uint32Array | null;
  /** `#rrggbb`, or null when the file names no color. */
  color: string | null;
  /** Index into `plates`. */
  plate: number;
};

export type ModelScene = {
  meshes: ModelMesh[];
  /** At least one; slicer projects can hold several build plates. */
  plates: string[];
  /** Millimetres for print files; OBJ and GLB come in any unit. */
  unit: "mm" | null;
  /** Slicers and CAD tools save Z up; OBJ and GLB from 3D apps are Y up. */
  up: "y" | "z";
};

/** More than a phone can draw; the viewer and worker stop here. */
export const MAX_MODEL_TRIANGLES = 5_000_000;

// The XML of 5 million triangles is about 400 MB; browsers cap one string
// near 512 MB.
const MAX_3MF_UNPACKED_BYTES = 512 * 1024 * 1024;
// Slicer pictures are a few hundred KB.
const MAX_PICTURE_BYTES = 16 * 1024 * 1024;
// Real projects place a few thousand parts. Shared parts let a small file
// ask for exponentially many, with no triangles to stop the walk.
const MAX_PLACED_PARTS = 100_000;

export class ModelTooBigError extends Error {
  constructor(message = "This model has too many triangles to show.") {
    super(message);
  }
}

// x' = x*t0 + y*t3 + z*t6 + t9, and so on: the 3MF matrix order.
type Transform = number[];
const IDENTITY: Transform = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];

/** First `inner`, then `outer`. */
const compose = (inner: Transform, outer: Transform): Transform => {
  const out: Transform = [];
  for (let row = 0; row < 4; row++) {
    for (let col = 0; col < 3; col++) {
      out[row * 3 + col] =
        inner[row * 3]! * outer[col]! +
        inner[row * 3 + 1]! * outer[3 + col]! +
        inner[row * 3 + 2]! * outer[6 + col]! +
        (row === 3 ? outer[9 + col]! : 0);
    }
  }
  return out;
};

const isIdentity = (t: Transform) => t.every((v, i) => v === IDENTITY[i]);

function transformed(positions: Float32Array, t: Transform, scale: number) {
  if (isIdentity(t) && scale === 1) return positions;
  const out = new Float32Array(positions.length);
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i]!;
    const y = positions[i + 1]!;
    const z = positions[i + 2]!;
    out[i] = (x * t[0]! + y * t[3]! + z * t[6]! + t[9]!) * scale;
    out[i + 1] = (x * t[1]! + y * t[4]! + z * t[7]! + t[10]!) * scale;
    out[i + 2] = (x * t[2]! + y * t[5]! + z * t[8]! + t[11]!) * scale;
  }
  return out;
}

class TriangleBudget {
  private used = 0;
  private corners = 0;
  private placed = 0;
  spend(count: number) {
    this.used += count;
    if (this.used > MAX_MODEL_TRIANGLES) throw new ModelTooBigError();
  }
  /** Each placement copies its corners, even ones few triangles use. */
  spendCorners(count: number) {
    this.corners += count;
    if (this.corners > MAX_MODEL_TRIANGLES * 3)
      throw new ModelTooBigError("This model has too many corners to show.");
  }
  place() {
    if (++this.placed > MAX_PLACED_PARTS)
      throw new ModelTooBigError("This model has too many parts to show.");
  }
}

/** Corner numbers from the file; anything a Uint32Array would change, such
 * as NaN or 2^32, would quietly point at another corner. */
const cornerList = (indices: number[]) => {
  if (!indices.every((i) => Number.isInteger(i) && i >= 0 && i <= 0xffffffff))
    throw new Error("This model points at corners it doesn't have.");
  return new Uint32Array(indices);
};

/**
 * The bytes unzipping an entry allocates, by the sizes the archive claims:
 * the unpacked size, or the stored size for an entry copied as it is.
 */
const unzipBytes = (file: UnzipFileInfo) =>
  Math.max(file.originalSize, file.size);

const tooMany = (triangles: number) => {
  if (triangles > MAX_MODEL_TRIANGLES) throw new ModelTooBigError();
};

const extension = (name: string) =>
  name.slice(name.lastIndexOf(".") + 1).toLowerCase();

function readByKind(name: string, bytes: Uint8Array) {
  const kind = extension(name);
  if (kind === "stl") return readStl(bytes);
  if (kind === "3mf") return read3mf(bytes);
  if (kind === "obj") return readObj(bytes);
  if (kind === "glb") return readGlb(bytes);
  throw new Error(`Not a model file: ${name}`);
}

/** Reads an STL, 3MF, OBJ or GLB file by its name. */
export function readModelFile(name: string, bytes: Uint8Array): ModelScene {
  const scene = readByKind(name, bytes);
  // One missing coordinate, or a corner past the last one, would leave the
  // whole picture blank instead of failing.
  const checked = new Set<Float32Array>();
  for (const { positions, indices } of scene.meshes) {
    const count = positions.length / 3;
    if (
      (!checked.has(positions) && !positions.every(Number.isFinite)) ||
      indices?.some((index) => index >= count)
    )
      throw new Error("This model points at corners it doesn't have.");
    checked.add(positions);
  }
  return scene;
}

// --- STL -------------------------------------------------------------------

function readBinaryStl(view: DataView, count: number) {
  if (count === 0) throw new Error("This STL file has no triangles.");
  tooMany(count);
  const positions = new Float32Array(count * 9);
  for (let i = 0; i < count; i++) {
    const offset = 84 + i * 50 + 12;
    for (let k = 0; k < 9; k++) {
      positions[i * 9 + k] = view.getFloat32(offset + k * 4, true);
    }
  }
  return single(positions);
}

export function readStl(bytes: Uint8Array): ModelScene {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = bytes.byteLength >= 84 ? view.getUint32(80, true) : -1;
  // Binary STL can also start with "solid", so trust the size first. Some
  // exporters add bytes after the triangles; text STL always says "solid".
  const fits = count >= 0 && 84 + count * 50 <= bytes.byteLength;
  const text = strFromU8(bytes.subarray(0, 5)) === "solid";
  if (fits && (84 + count * 50 === bytes.byteLength || !text)) {
    return readBinaryStl(view, count);
  }
  const values: number[] = [];
  for (const match of new TextDecoder()
    .decode(bytes)
    .matchAll(/vertex\s+(\S+)\s+(\S+)\s+(\S+)/g)) {
    values.push(Number(match[1]), Number(match[2]), Number(match[3]));
    if (values.length % 9 === 0) tooMany(values.length / 9);
  }
  if (values.length < 9) {
    // A binary file may say "solid" and still carry bytes after its triangles.
    if (fits) return readBinaryStl(view, count);
    throw new Error("This STL file has no triangles.");
  }
  return single(
    new Float32Array(values.slice(0, values.length - (values.length % 9))),
  );
}

const single = (positions: Float32Array): ModelScene => ({
  meshes: [{ positions, indices: null, color: null, plate: 0 }],
  plates: ["Plate 1"],
  unit: "mm",
  up: "z",
});

// --- OBJ -------------------------------------------------------------------

export function readObj(bytes: Uint8Array): ModelScene {
  const text = new TextDecoder().decode(bytes);
  const vertices: number[] = [];
  const indices: number[] = [];
  for (const line of text.split("\n")) {
    // Records may be separated by tabs as well as spaces.
    const [kind, ...fields] = line.trim().split(/\s+/);
    if (kind === "v") {
      vertices.push(Number(fields[0]), Number(fields[1]), Number(fields[2]));
    } else if (kind === "f") {
      const count = vertices.length / 3;
      // "f 1/2/3 4/5/6 ..." uses the first number; negatives count back.
      const corners = fields.map((corner) => {
        const index = Number.parseInt(corner, 10);
        return index < 0 ? count + index : index - 1;
      });
      // A polygon becomes a fan of triangles.
      for (let i = 1; i + 1 < corners.length; i++) {
        indices.push(corners[0]!, corners[i]!, corners[i + 1]!);
      }
      tooMany(indices.length / 3);
    }
  }
  if (indices.length === 0) throw new Error("This OBJ file has no faces.");
  return {
    meshes: [
      {
        positions: new Float32Array(vertices),
        indices: cornerList(indices),
        color: null,
        plate: 0,
      },
    ],
    plates: ["Plate 1"],
    unit: null,
    up: "y",
  };
}

// --- 3MF -------------------------------------------------------------------

const UNIT_MM: Record<string, number> = {
  micron: 0.001,
  millimeter: 1,
  centimeter: 10,
  inch: 25.4,
  foot: 304.8,
  meter: 1000,
};

const attrPatterns = new Map<string, RegExp>();
const attr = (tag: string, name: string) => {
  let pattern = attrPatterns.get(name);
  if (!pattern) {
    // XML allows either quote and spaces around "=".
    pattern = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`);
    attrPatterns.set(name, pattern);
  }
  const match = pattern.exec(tag);
  return match ? (match[1] ?? match[2]) : undefined;
};

const numbers = (value: string | undefined) =>
  value ? value.trim().split(/\s+/).map(Number) : null;

// Tags may carry a namespace prefix, like <m:colorgroup>. A tag never
// spans a "<", so a crafted file with tags left open can't make each one
// scan to the end.
const tagPattern = (name: string) =>
  new RegExp(`<(?:\\w+:)?${name}\\b[^<>]*>`, "g");

/**
 * Each `<name .../>` or `<name ...>...</name>`, in order. A block left open
 * ends the walk: searching on from every later opener would take quadratic
 * time on a crafted file.
 */
function* blocks(xml: string, name: string) {
  const open = tagPattern(name);
  const close = new RegExp(`</(?:\\w+:)?${name}>`, "g");
  for (let tag = open.exec(xml); tag; tag = open.exec(xml)) {
    if (tag[0].endsWith("/>")) {
      yield tag[0];
      continue;
    }
    close.lastIndex = open.lastIndex;
    if (!close.exec(xml)) return;
    yield xml.slice(tag.index, close.lastIndex);
    open.lastIndex = close.lastIndex;
  }
}

type ObjectDef = {
  vertices: Float32Array | null;
  triangles: Uint32Array | null;
  /** A color per triangle, when triangles name their own. */
  triangleColors: Array<string | null> | null;
  color: string | null;
  components: Array<{ path: string; id: string; transform: Transform }>;
};

type ModelPart = {
  unit: number;
  objects: Map<string, ObjectDef>;
  build: Array<{ id: string; path: string | null; transform: Transform }>;
};

const hexColor = (value: string | undefined) =>
  value && /^#[0-9a-f]{6}/i.test(value)
    ? value.slice(0, 7).toLowerCase()
    : null;

type ColorLookup = (
  pid: string | undefined,
  index: string | undefined,
) => string | null;

/** Basematerials and colorgroups give colors by group id and index. */
function readColorGroups(xml: string): ColorLookup {
  const groups = new Map<string, Array<string | null>>();
  for (const [name, item, key] of [
    ["basematerials", "base", "displaycolor"],
    ["colorgroup", "color", "color"],
  ] as const) {
    for (const block of blocks(xml, name)) {
      const colors = [...block.matchAll(tagPattern(item))].map(([tag]) =>
        hexColor(attr(tag, key)),
      );
      groups.set(attr(block, "id") ?? "", colors);
    }
  }
  return (pid, index) =>
    pid === undefined ? null : (groups.get(pid)?.[Number(index ?? 0)] ?? null);
}

/** One object's mesh, with a color per triangle when triangles name one. */
function readMesh(mesh: string, open: string, lookup: ColorLookup) {
  const color = lookup(attr(open, "pid"), attr(open, "pindex"));
  const vertices: number[] = [];
  for (const [tag] of mesh.matchAll(/<(?:\w+:)?vertex\s[^<>]*>/g)) {
    // Attributes come in any order.
    vertices.push(
      Number(attr(tag, "x")),
      Number(attr(tag, "y")),
      Number(attr(tag, "z")),
    );
  }
  const triangles: number[] = [];
  const colors: Array<string | null> = [];
  let ownColors = false;
  for (const [tag] of mesh.matchAll(/<(?:\w+:)?triangle\s[^<>]*>/g)) {
    triangles.push(
      Number(attr(tag, "v1")),
      Number(attr(tag, "v2")),
      Number(attr(tag, "v3")),
    );
    // Checking for the text first skips the slow lookups on plain files.
    const pid = tag.includes("pid") ? attr(tag, "pid") : undefined;
    const p1 = tag.includes("p1") ? attr(tag, "p1") : undefined;
    ownColors ||= pid !== undefined || p1 !== undefined;
    colors.push(
      pid !== undefined || p1 !== undefined
        ? (lookup(pid ?? attr(open, "pid"), p1 ?? attr(open, "pindex")) ??
            color)
        : color,
    );
  }
  return {
    vertices: new Float32Array(vertices),
    triangles: cornerList(triangles),
    triangleColors: ownColors ? colors : null,
  };
}

function parseModelPart(xml: string, path: string): ModelPart {
  const unit =
    UNIT_MM[
      attr(/<model\b[^<>]*>/.exec(xml)?.[0] ?? "", "unit") ?? "millimeter"
    ] ?? 1;
  const lookup = readColorGroups(xml);

  const objects = new Map<string, ObjectDef>();
  for (const block of blocks(xml, "object")) {
    const open = /<(?:\w+:)?object\b[^<>]*>/.exec(block)?.[0] ?? "";
    const mesh = blocks(block, "mesh").next().value;
    objects.set(attr(open, "id") ?? "", {
      vertices: null,
      triangles: null,
      triangleColors: null,
      ...(mesh ? readMesh(mesh, open, lookup) : {}),
      color: lookup(attr(open, "pid"), attr(open, "pindex")),
      components: [...block.matchAll(tagPattern("component"))].map(([tag]) => ({
        path: attr(tag, "p:path") ?? path,
        id: attr(tag, "objectid") ?? "",
        transform: numbers(attr(tag, "transform")) ?? IDENTITY,
      })),
    });
  }

  const build = [...xml.matchAll(tagPattern("item"))].map(([tag]) => ({
    id: attr(tag, "objectid") ?? "",
    path: attr(tag, "p:path") ?? null,
    transform: numbers(attr(tag, "transform")) ?? IDENTITY,
  }));
  return { unit, objects, build };
}

const zipPath = (path: string) => path.replace(/^\//, "");

/** Bambu Studio and OrcaSlicer: which filament each object uses, and plates. */
// One branch per setting the two slicers write.
// fallow-ignore-next-line complexity
function readSlicerSettings(files: Record<string, Uint8Array>) {
  const settingsJson = files["Metadata/project_settings.config"];
  let filaments: string[] = [];
  if (settingsJson) {
    try {
      const settings = JSON.parse(strFromU8(settingsJson)) as {
        filament_colour?: unknown;
      };
      if (Array.isArray(settings.filament_colour)) {
        filaments = settings.filament_colour.map(String);
      }
    } catch {
      // Not JSON: older files keep this as INI. Colors stay unknown.
    }
  }
  const xml = files["Metadata/model_settings.config"];
  const extruders = new Map<string, number>();
  const partExtruders = new Map<string, number>();
  const plates: Array<{ name: string; objects: Set<string> }> = [];
  if (xml) {
    const text = strFromU8(xml);
    const extruderOf = (block: string) =>
      Number(/key="extruder" value="(\d+)"/.exec(block)?.[1] ?? 0);
    for (const block of blocks(text, "object")) {
      const id = attr(block, "id") ?? "";
      const head = block.split("<part")[0] ?? "";
      if (extruderOf(head)) extruders.set(id, extruderOf(head));
      for (const part of blocks(block, "part")) {
        if (extruderOf(part))
          partExtruders.set(`${id}/${attr(part, "id")}`, extruderOf(part));
      }
    }
    for (const block of blocks(text, "plate")) {
      const number = /key="plater_id" value="(\d+)"/.exec(block)?.[1];
      const name = /key="plater_name" value="([^"]*)"/.exec(block)?.[1];
      plates.push({
        name: name || `Plate ${number ?? plates.length + 1}`,
        objects: new Set(
          [...block.matchAll(/key="object_id" value="([^"]*)"/g)].map(
            (m) => m[1]!,
          ),
        ),
      });
    }
  }
  const filament = (extruder: number | undefined) =>
    extruder ? hexColor(filaments[extruder - 1]) : null;
  return {
    plates,
    objectColor: (id: string) => filament(extruders.get(id)),
    partColor: (object: string, part: string) =>
      filament(partExtruders.get(`${object}/${part}`)),
  };
}

export function read3mf(bytes: Uint8Array): ModelScene {
  // Pictures and print settings can be most of a project; leave them packed.
  let unpacked = 0;
  const files = unzipSync(bytes, {
    filter: (file) => {
      if (
        !/\.(model|rels)$/i.test(file.name) &&
        !/^Metadata\/(model|project)_settings\.config$/.test(file.name)
      )
        return false;
      // The sizes come from the file itself; unpacking past this would run
      // out of memory long before the triangle limit is reached.
      unpacked += unzipBytes(file);
      if (unpacked > MAX_3MF_UNPACKED_BYTES)
        throw new ModelTooBigError(
          "This 3MF file unpacks to more than 512 MB.",
        );
      return true;
    },
  });
  const rootPath =
    relationTarget(files["_rels/.rels"], "3dmodel") ?? "/3D/3dmodel.model";

  const parts = new Map<string, ModelPart>();
  const part = (path: string) => {
    let found = parts.get(path);
    if (!found) {
      const data =
        files[zipPath(path)] ??
        Object.entries(files).find(
          ([name]) => name.toLowerCase() === zipPath(path).toLowerCase(),
        )?.[1];
      if (!data) throw new Error(`This 3MF file is missing ${path}.`);
      found = parseModelPart(strFromU8(data), path);
      parts.set(path, found);
    }
    return found;
  };
  const root = part(rootPath);
  const slicer = readSlicerSettings(files);
  const plateNames = slicer.plates.length
    ? slicer.plates.map((plate) => plate.name)
    : ["Plate 1"];
  const budget = new TriangleBudget();
  const meshes: ModelMesh[] = [];

  const emit = (
    path: string,
    id: string,
    transform: Transform,
    inherited: string | null,
    plate: number,
    depth: number,
  ) => {
    if (depth > 16) throw new Error("This 3MF file nests objects too deeply.");
    budget.place();
    const source = part(path);
    const def = source.objects.get(id);
    if (!def) return;
    for (const component of def.components) {
      emit(
        component.path,
        component.id,
        compose(component.transform, transform),
        // Bambu stores a part's filament under the top object.
        (depth === 0 ? slicer.partColor(id, component.id) : null) ??
          def.color ??
          inherited,
        plate,
        depth + 1,
      );
    }
    if (!def.vertices || !def.triangles?.length) return;
    budget.spend(def.triangles.length / 3);
    budget.spendCorners(def.vertices.length / 3);
    const positions = transformed(def.vertices, transform, source.unit);
    if (!def.triangleColors) {
      meshes.push({
        positions,
        indices: def.triangles,
        color: def.color ?? inherited,
        plate,
      });
      return;
    }
    // One mesh per color, sharing the corners.
    const byColor = new Map<string | null, number[]>();
    def.triangleColors.forEach((color, triangle) => {
      const key = color ?? inherited;
      const list = byColor.get(key) ?? [];
      list.push(
        def.triangles![triangle * 3]!,
        def.triangles![triangle * 3 + 1]!,
        def.triangles![triangle * 3 + 2]!,
      );
      byColor.set(key, list);
    });
    for (const [color, list] of byColor) {
      meshes.push({ positions, indices: new Uint32Array(list), color, plate });
    }
  };

  for (const item of root.build) {
    const plate = Math.max(
      0,
      slicer.plates.findIndex((p) => p.objects.has(item.id)),
    );
    emit(
      item.path ?? rootPath,
      item.id,
      item.transform,
      slicer.objectColor(item.id),
      plate,
      0,
    );
  }
  if (meshes.length === 0) throw new Error("This 3MF file has no triangles.");
  return { meshes, plates: plateNames, unit: "mm", up: "z" };
}

/** The target of a package relationship whose type ends in `type`. */
function relationTarget(rels: Uint8Array | undefined, type: string) {
  if (!rels) return null;
  for (const [tag] of strFromU8(rels).matchAll(/<Relationship\b[^<>]*>/g)) {
    if (attr(tag, "Type")?.endsWith(`/${type}`))
      return attr(tag, "Target") ?? null;
  }
  return null;
}

/** The picture a slicer saved in a 3MF file, or null. */
export function read3mfPicture(bytes: Uint8Array) {
  // The sizes come from the file, and repeated names each pass a cap per
  // entry, so everything unpacked here shares one budget.
  let unpacked = 0;
  const fits = (file: UnzipFileInfo) => {
    const size = unzipBytes(file);
    if (size > MAX_PICTURE_BYTES || unpacked + size > MAX_PICTURE_BYTES * 4)
      return false;
    unpacked += size;
    return true;
  };
  const target = relationTarget(
    unzipSync(bytes, { filter: (f) => f.name === "_rels/.rels" && fits(f) })[
      "_rels/.rels"
    ],
    "metadata/thumbnail",
  );
  const wanted = [target, "/Metadata/plate_1.png", "/Metadata/thumbnail.png"]
    .filter(Boolean)
    .map((path) => zipPath(path!).toLowerCase());
  const files = unzipSync(bytes, {
    filter: (f) => wanted.includes(f.name.toLowerCase()) && fits(f),
  });
  for (const path of wanted) {
    const entry = Object.entries(files).find(
      ([name]) => name.toLowerCase() === path,
    );
    if (entry && entry[1].byteLength > 0) {
      return {
        bytes: entry[1],
        type: /\.jpe?g$/i.test(path) ? "image/jpeg" : "image/png",
      };
    }
  }
  return null;
}

// --- GLB -------------------------------------------------------------------

type Gltf = {
  scene?: number;
  scenes?: Array<{ nodes?: number[] }>;
  nodes?: Array<{
    mesh?: number;
    children?: number[];
    matrix?: number[];
    translation?: number[];
    rotation?: number[];
    scale?: number[];
    extensions?: {
      EXT_mesh_gpu_instancing?: { attributes?: Record<string, number> };
    };
  }>;
  meshes?: Array<{
    primitives: Array<{
      attributes: { POSITION?: number };
      indices?: number;
      material?: number;
      mode?: number;
      extensions?: Record<string, unknown>;
    }>;
  }>;
  accessors?: Array<{
    bufferView?: number;
    byteOffset?: number;
    componentType: number;
    count: number;
    type: string;
    sparse?: unknown;
  }>;
  bufferViews?: Array<{
    buffer?: number;
    extensions?: Record<string, unknown>;
    byteOffset?: number;
    byteLength: number;
    byteStride?: number;
  }>;
  materials?: Array<{
    pbrMetallicRoughness?: { baseColorFactor?: number[] };
  }>;
};

const nodeTransform = (node: NonNullable<Gltf["nodes"]>[number]): Transform => {
  const m = node.matrix;
  if (m?.length === 16) {
    return [
      m[0]!,
      m[1]!,
      m[2]!,
      m[4]!,
      m[5]!,
      m[6]!,
      m[8]!,
      m[9]!,
      m[10]!,
      m[12]!,
      m[13]!,
      m[14]!,
    ];
  }
  const [x, y, z, w] = node.rotation ?? [0, 0, 0, 1];
  const [sx, sy, sz] = node.scale ?? [1, 1, 1];
  const [tx, ty, tz] = node.translation ?? [0, 0, 0];
  // Rotation matrix columns, scaled, in the row-vector order above.
  return [
    (1 - 2 * (y! * y! + z! * z!)) * sx!,
    2 * (x! * y! + z! * w!) * sx!,
    2 * (x! * z! - y! * w!) * sx!,
    2 * (x! * y! - z! * w!) * sy!,
    (1 - 2 * (x! * x! + z! * z!)) * sy!,
    2 * (y! * z! + x! * w!) * sy!,
    2 * (x! * z! + y! * w!) * sz!,
    2 * (y! * z! - x! * w!) * sz!,
    (1 - 2 * (x! * x! + y! * y!)) * sz!,
    tx!,
    ty!,
    tz!,
  ];
};

const toHex = (factor: number[] | undefined) => {
  if (!factor) return null;
  // glTF colors are linear; the card picture wants screen colors.
  const channel = (value: number) =>
    Math.round(
      255 *
        (value <= 0.0031308
          ? value * 12.92
          : 1.055 * value ** (1 / 2.4) - 0.055),
    )
      .toString(16)
      .padStart(2, "0");
  return `#${channel(factor[0]!)}${channel(factor[1]!)}${channel(factor[2]!)}`;
};

function glbJson(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== 0x46546c67)
    throw new Error("Not a GLB file.");
  const jsonLength = view.getUint32(12, true);
  const gltf = JSON.parse(
    new TextDecoder().decode(bytes.subarray(20, 20 + jsonLength)),
  ) as Gltf;
  return { view, gltf, binStart: 20 + jsonLength + 8 };
}

// Lists of corners per glTF draw mode: 4 is triangles, 5 strips, 6 fans.
const glbTriangles = (mode: number, corners: number) =>
  mode === 4 ? corners / 3 : mode > 4 ? Math.max(corners - 2, 0) : 0;

/** GPU instancing draws a node's mesh once per entry in its lists. */
const glbCopies = (gltf: Gltf, node: NonNullable<Gltf["nodes"]>[number]) => {
  const lists = node.extensions?.EXT_mesh_gpu_instancing?.attributes;
  if (!lists) return 1;
  return gltf.accessors?.[Object.values(lists)[0] ?? -1]?.count ?? 1;
};

/**
 * Throws `ModelTooBigError` when a GLB draws more than the viewer allows,
 * from its JSON alone. The viewer reads GLB with three.js for its textures
 * and checks this first.
 */
export function checkGlbSize(bytes: Uint8Array) {
  const { gltf } = glbJson(bytes);
  const budget = new TriangleBudget();
  // Same walk as readGlb's, minus the transforms; every glTF field is optional.
  // fallow-ignore-next-line complexity
  const visit = (nodeIndex: number, depth: number) => {
    const node = gltf.nodes?.[nodeIndex];
    if (!node) return;
    // Skipping deeper nodes would hide them from the limits; three.js
    // still loads them.
    if (depth > 64) throw new Error("This GLB file nests nodes too deeply.");
    budget.place();
    for (const primitive of gltf.meshes?.[node.mesh ?? -1]?.primitives ?? []) {
      const accessor =
        gltf.accessors?.[
          primitive.indices ?? primitive.attributes.POSITION ?? -1
        ];
      budget.spend(
        glbTriangles(primitive.mode ?? 4, accessor?.count ?? 0) *
          glbCopies(gltf, node),
      );
    }
    for (const child of node.children ?? []) visit(child, depth + 1);
  };
  for (const node of gltf.scenes?.[gltf.scene ?? 0]?.nodes ?? [])
    visit(node, 0);
}

/** Geometry and plain colors of a GLB file; textures are left out. */
export function readGlb(bytes: Uint8Array): ModelScene {
  const { view, gltf, binStart } = glbJson(bytes);
  const budget = new TriangleBudget();

  // Each glTF storage layout Staaash reads, and each one it refuses.
  // fallow-ignore-next-line complexity
  const read = (index: number, kind: "positions" | "indices") => {
    const accessor = gltf.accessors?.[index];
    // Counts come from the file, so check them before allocating.
    if (accessor && accessor.count > MAX_MODEL_TRIANGLES * 3) {
      throw new ModelTooBigError();
    }
    const bufferView = gltf.bufferViews?.[accessor?.bufferView ?? -1];
    const size = { 5121: 1, 5123: 2, 5125: 4 }[accessor?.componentType ?? 0];
    // Only plain bytes in the file's own BIN chunk read as they are; meshopt
    // and other extensions, or outside buffers, would read as noise.
    if (
      !accessor ||
      accessor.sparse ||
      !bufferView ||
      (bufferView.buffer ?? 0) !== 0 ||
      bufferView.extensions ||
      (kind === "indices" && !size)
    ) {
      throw new Error(
        "This GLB file stores its model in a way Staaash can't read.",
      );
    }
    const start =
      binStart + (bufferView.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
    if (kind === "indices") {
      const out = new Uint32Array(accessor.count);
      for (let i = 0; i < accessor.count; i++) {
        out[i] =
          size === 1
            ? view.getUint8(start + i)
            : size === 2
              ? view.getUint16(start + i * 2, true)
              : view.getUint32(start + i * 4, true);
      }
      return out;
    }
    if (accessor.componentType !== 5126 || accessor.type !== "VEC3") {
      throw new Error(
        "This GLB file stores its model in a way Staaash can't read.",
      );
    }
    const stride = bufferView.byteStride ?? 12;
    const out = new Float32Array(accessor.count * 3);
    for (let i = 0; i < accessor.count; i++) {
      for (let k = 0; k < 3; k++) {
        out[i * 3 + k] = view.getFloat32(start + i * stride + k * 4, true);
      }
    }
    return out;
  };

  const meshes: ModelMesh[] = [];
  // fallow-ignore-next-line complexity
  const visit = (nodeIndex: number, parent: Transform, depth: number) => {
    const node = gltf.nodes?.[nodeIndex];
    if (!node) return;
    // Skipping deeper nodes would hide them from the limits; three.js
    // still loads them.
    if (depth > 64) throw new Error("This GLB file nests nodes too deeply.");
    budget.place();
    // The card picture would show one copy where the viewer shows them all.
    if (node.extensions?.EXT_mesh_gpu_instancing) {
      throw new Error(
        "This GLB file stores its model in a way Staaash can't read.",
      );
    }
    const transform = compose(nodeTransform(node), parent);
    for (const primitive of gltf.meshes?.[node.mesh ?? -1]?.primitives ?? []) {
      // Points and lines draw no surface. Strips and fans do, and the card
      // picture would leave them out where the viewer draws them.
      const mode = primitive.mode ?? 4;
      if (mode > 4) {
        throw new Error(
          "This GLB file stores its model in a way Staaash can't read.",
        );
      }
      if (mode !== 4 || primitive.attributes.POSITION === undefined) continue;
      if (primitive.extensions?.KHR_draco_mesh_compression) {
        throw new Error(
          "This GLB file is compressed in a way Staaash can't read.",
        );
      }
      const positions = read(
        primitive.attributes.POSITION,
        "positions",
      ) as Float32Array;
      const indices =
        primitive.indices === undefined
          ? null
          : (read(primitive.indices, "indices") as Uint32Array);
      budget.spend((indices?.length ?? positions.length / 3) / 3);
      budget.spendCorners(positions.length / 3);
      meshes.push({
        positions: transformed(positions, transform, 1),
        indices,
        color: toHex(
          gltf.materials?.[primitive.material ?? -1]?.pbrMetallicRoughness
            ?.baseColorFactor,
        ),
        plate: 0,
      });
    }
    for (const child of node.children ?? []) visit(child, transform, depth + 1);
  };
  const scene = gltf.scenes?.[gltf.scene ?? 0];
  for (const node of scene?.nodes ?? []) visit(node, IDENTITY, 0);
  if (meshes.length === 0) throw new Error("This GLB file has no triangles.");
  return { meshes, plates: ["Plate 1"], unit: null, up: "y" };
}
