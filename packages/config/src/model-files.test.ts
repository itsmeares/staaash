import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vite-plus/test";

import {
  checkGlbSize,
  read3mf,
  read3mfPicture,
  readGlb,
  readModelFile,
  readObj,
  readStl,
  type ModelScene,
} from "./model-files.js";

const TRIANGLE = [0, 0, 0, 10, 0, 0, 0, 10, 0];

const binaryStl = (triangles: number[][]) => {
  const bytes = new Uint8Array(84 + triangles.length * 50);
  const view = new DataView(bytes.buffer);
  // Some exporters start binary files with "solid" too.
  bytes.set(strToU8("solid exported"));
  view.setUint32(80, triangles.length, true);
  triangles.forEach((corners, i) => {
    corners.forEach((value, k) => {
      view.setFloat32(84 + i * 50 + 12 + k * 4, value, true);
    });
  });
  return bytes;
};

/** Each mesh's triangles as corner lists, after indices and transforms. */
const corners = (scene: ModelScene) =>
  scene.meshes.map(({ positions, indices }) => {
    const order =
      indices ?? Array.from({ length: positions.length / 3 }, (_, i) => i);
    return [...order].flatMap((i) =>
      Array.from(positions.subarray(i * 3, i * 3 + 3)),
    );
  });

describe("readStl", () => {
  it("reads binary and text STL the same way", () => {
    const text = strToU8(`solid part
  facet normal 0 0 1
    outer loop
      vertex 0 0 0
      vertex 10 0 0
      vertex 0 10 0
    endloop
  endfacet
endsolid part`);

    for (const scene of [readStl(binaryStl([TRIANGLE])), readStl(text)]) {
      expect(corners(scene)).toEqual([TRIANGLE]);
      expect(scene).toMatchObject({ unit: "mm", up: "z", plates: ["Plate 1"] });
    }
  });

  it("reads binary files with bytes after the triangles", () => {
    const padded = new Uint8Array(84 + 50 + 16);
    const binary = binaryStl([TRIANGLE]);
    binary.set(strToU8("exported by CAD"));
    padded.set(binary);

    expect(corners(readStl(padded))).toEqual([TRIANGLE]);

    // Many exporters start binary files with "solid" too.
    const solid = new Uint8Array(84 + 50 + 16);
    solid.set(binaryStl([TRIANGLE]));
    expect(corners(readStl(solid))).toEqual([TRIANGLE]);
  });

  it("refuses a file with no triangles", () => {
    expect(() => readStl(strToU8("solid empty\nendsolid empty"))).toThrow(
      "no triangles",
    );
    expect(() => readStl(binaryStl([]))).toThrow("no triangles");
  });
});

describe("readObj", () => {
  it("splits polygons into triangles and counts negative indices back", () => {
    const scene = readObj(
      strToU8(
        [
          "v 0 0 0",
          "v 1 0 0",
          "v 1 1 0",
          "v 0 1 0",
          "f 1/1/1 2/2/2 3/3/3 4/4/4",
          "f -4 -3 -2",
          // Tabs separate records too.
          "v\t2 0 0",
          "f\t1\t2\t5",
        ].join("\n"),
      ),
    );

    expect([...scene.meshes[0]!.indices!]).toEqual([
      0, 1, 2, 0, 2, 3, 0, 1, 2, 0, 1, 4,
    ]);
    expect(scene).toMatchObject({ unit: null, up: "y" });
  });

  it("refuses names that are not model files", () => {
    expect(() => readModelFile("part.constructor", strToU8("v 0 0 0"))).toThrow(
      "Not a model file",
    );
  });

  it("refuses corners that don't exist", () => {
    expect(() =>
      readModelFile("part.obj", strToU8("v 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3")),
    ).toThrow("corners");
    expect(() =>
      readModelFile("part.obj", strToU8("v 0 0 0\nv 1 0 0\nf 1 2 9")),
    ).toThrow("corners");
    expect(() =>
      readModelFile("part.obj", strToU8("v 0 0 0\nv 1 0 0\nf 1 2 x")),
    ).toThrow("corners");
    // 2^32 + 1 would wrap to corner 0.
    expect(() =>
      readModelFile(
        "part.obj",
        strToU8("v 0 0 0\nv 1 0 0\nv 0 1 0\nf 4294967297 2 3"),
      ),
    ).toThrow("corners");
    expect(() =>
      read3mf(
        pack({
          "3D/3dmodel.model": model(
            `<resources><object id="1"><mesh><vertices><vertex x="0" y="0" z="0"/></vertices><triangles><triangle v1="0" v2="0"/></triangles></mesh></object></resources><build><item objectid="1"/></build>`,
          ),
        }),
      ),
    ).toThrow("corners");
  });
});

const model = (body: string, unit = "millimeter") =>
  `<?xml version="1.0" encoding="UTF-8"?>
<model unit="${unit}" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06">
${body}
</model>`;

const mesh = `<mesh><vertices>
  <vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/>
</vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh>`;

const pack = (files: Record<string, string | Uint8Array>) =>
  zipSync(
    Object.fromEntries(
      Object.entries(files).map(([name, data]) => [
        name,
        typeof data === "string" ? strToU8(data) : data,
      ]),
    ),
  );

describe("read3mf", () => {
  it("converts units to millimetres and places parts where the build puts them", () => {
    const scene = read3mf(
      pack({
        "3D/3dmodel.model": model(
          `<resources>
  <basematerials id="5"><base name="Red" displaycolor="#FF0000FF"/></basematerials>
  <object id="1" type="model" pid="5" pindex="0">${mesh}</object>
  <object id="2" type="model"><components>
    <component objectid="1" transform="1 0 0 0 1 0 0 0 1 2 0 0"/>
  </components></object>
</resources>
<build><item objectid="2" transform="1 0 0 0 1 0 0 0 1 0 0 3"/></build>`,
          "centimeter",
        ),
      }),
    );

    expect(scene.meshes).toHaveLength(1);
    expect(scene.meshes[0]!.color).toBe("#ff0000");
    expect(corners(scene)).toEqual([[20, 0, 30, 30, 0, 30, 20, 10, 30]]);
    expect(scene).toMatchObject({ unit: "mm", up: "z" });
  });

  it("reads attributes in any order and either quote", () => {
    const scene = read3mf(
      pack({
        "3D/3dmodel.model": `<model unit='centimeter' xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><object id='1'><mesh><vertices>
  <vertex z="0" y="0" x="0"/><vertex y='0' x = '1' z='0'/><vertex x="0" z="0" y="1"/>
</vertices><triangles><triangle v3="2" v1="0" v2="1"/></triangles></mesh></object></resources><build><item objectid='1'/></build></model>`,
      }),
    );

    expect(corners(scene)).toEqual([[0, 0, 0, 10, 0, 0, 0, 10, 0]]);
  });

  it("splits triangles that name their own color", () => {
    const scene = read3mf(
      pack({
        "3D/3dmodel.model": model(`<resources>
  <m:colorgroup id="7" xmlns:m="http://schemas.microsoft.com/3dmanufacturing/material/2015/02">
    <m:color color="#00FF00"/><m:color color="#0000FF"/>
  </m:colorgroup>
  <object id="1" type="model" pid="7" pindex="1"><mesh><vertices>
    <vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/>
    <vertex x="0" y="1" z="0"/><vertex x="1" y="1" z="0"/>
  </vertices><triangles>
    <triangle v1="0" v2="1" v3="2" pid="7" p1="0"/>
    <triangle v1="1" v2="3" v3="2" pid="7" p1="1"/>
    <triangle v1="0" v2="3" v3="2" pid="7"/>
  </triangles></mesh></object>
</resources>
<build><item objectid="1"/></build>`),
      }),
    );

    expect(scene.meshes.map((m) => [m.color, [...m.indices!]])).toEqual([
      ["#00ff00", [0, 1, 2]],
      // No p1 means the object's own index.
      ["#0000ff", [1, 3, 2, 0, 3, 2]],
    ]);
  });

  it("reads Bambu and Orca filament colors, part files and plates", () => {
    const scene = read3mf(
      pack({
        "_rels/.rels": `<Relationships><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>`,
        "3D/3dmodel.model": model(`<resources>
  <object id="2" type="model"><components>
    <component p:path="/3D/Objects/object_1.model" objectid="1"/>
  </components></object>
  <object id="4" type="model"><components>
    <component p:path="/3D/Objects/object_1.model" objectid="1"/>
  </components></object>
</resources>
<build><item objectid="2"/><item objectid="4"/></build>`),
        "3D/Objects/object_1.model": model(
          `<resources><object id="1" type="model">${mesh}</object></resources>`,
        ),
        "Metadata/project_settings.config": JSON.stringify({
          filament_colour: ["#26A69A", "#FF6A13"],
        }),
        "Metadata/model_settings.config": `<config>
  <object id="2"><metadata key="extruder" value="1"/><part id="1" subtype="normal_part"></part></object>
  <object id="4"><metadata key="extruder" value="1"/><part id="1" subtype="normal_part"><metadata key="extruder" value="2"/></part></object>
  <plate><metadata key="plater_id" value="1"/><metadata key="plater_name" value=""/>
    <model_instance><metadata key="object_id" value="2"/></model_instance></plate>
  <plate><metadata key="plater_id" value="2"/><metadata key="plater_name" value="Spares"/>
    <model_instance><metadata key="object_id" value="4"/></model_instance></plate>
</config>`,
      }),
    );

    expect(scene.plates).toEqual(["Plate 1", "Spares"]);
    expect(scene.meshes.map((m) => [m.plate, m.color])).toEqual([
      [0, "#26a69a"],
      [1, "#ff6a13"],
    ]);
  });

  it("stops at too many placed parts, even with no triangles", () => {
    // Each object places the next one 4 times: 4^12 parts from 12 lines.
    const objects = Array.from(
      { length: 12 },
      (_, i) =>
        `<object id="${i + 1}" type="model"><components>${`<component objectid="${i + 2}"/>`.repeat(4)}</components></object>`,
    ).join("");
    const bytes = pack({
      "3D/3dmodel.model": model(
        `<resources>${objects}<object id="13" type="model"/></resources><build><item objectid="1"/></build>`,
      ),
    });

    expect(() => read3mf(bytes)).toThrow("too many parts");
  });

  it("reads tags left open in linear time", () => {
    // Searching on from each open tag would take minutes here.
    const open = '<object id="1">'.repeat(200_000);
    const bytes = pack({
      "3D/3dmodel.model": model(
        `<resources><object id="1">${mesh}</object>${open}<model</resources><build><item objectid="1"/></build>`,
      ),
      "Metadata/model_settings.config": `<config>${'<plate><part id="1">'.repeat(100_000)}</config>`,
    });

    const started = performance.now();
    expect(read3mf(bytes).meshes).toHaveLength(1);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it("counts the corners each placement copies", () => {
    // 2,000 corners placed 8,000 times is 16M corners for one triangle each.
    const corners = '<vertex x="0" y="0" z="0"/>'.repeat(2000);
    const items =
      '<item objectid="1" transform="1 0 0 0 1 0 0 0 1 1 0 0"/>'.repeat(8000);
    const bytes = pack({
      "3D/3dmodel.model": model(
        `<resources><object id="1"><mesh><vertices>${corners}</vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object></resources><build>${items}</build>`,
      ),
    });

    expect(() => read3mf(bytes)).toThrow("too many corners");
  });

  it("refuses an archive that claims more than it can unpack", () => {
    // Stored, because fflate refuses a compressed entry that claims this much.
    const bytes = zipSync(
      {
        "3D/3dmodel.model": strToU8(
          model(
            `<resources><object id="1">${mesh}</object></resources><build><item objectid="1"/></build>`,
          ),
        ),
      },
      { level: 0 },
    );
    // The central directory's uncompressed size, which the uploader controls.
    const view = new DataView(bytes.buffer);
    const entry = bytes.findIndex(
      (_, i) => view.getUint32(i, true) === 0x02014b50,
    );
    view.setUint32(entry + 24, 0x7fffffff, true);

    expect(() => read3mf(bytes)).toThrow("more than 512 MB");
  });

  it("finds the picture the slicer saved", () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const rels = `<Relationships><Relationship Target="/Metadata/plate_1.png" Id="rel1" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/thumbnail"/></Relationships>`;
    const bytes = pack({
      "_rels/.rels": rels,
      "Metadata/plate_1.png": png,
      "3D/3dmodel.model": model(`<resources/><build/>`),
    });

    expect(read3mfPicture(bytes)).toEqual({ bytes: png, type: "image/png" });
    expect(read3mfPicture(pack({ "3D/3dmodel.model": model("") }))).toBeNull();

    // Sizes the file claims for itself: a picture that says it unpacks past
    // the limit (offset 24) is skipped, and one stored past the end of the
    // file (offset 20) makes the file invalid.
    const claiming = (offset: number) => {
      const stored = zipSync(
        { "_rels/.rels": strToU8(rels), "Metadata/plate_1.png": png },
        { level: 0 },
      );
      const view = new DataView(stored.buffer);
      for (let i = 0; i + 4 <= stored.length; i++) {
        if (view.getUint32(i, true) === 0x02014b50) {
          view.setUint32(i + offset, 0x7fffffff, true);
        }
      }
      return stored;
    };
    expect(read3mfPicture(claiming(24))).toBeNull();
    expect(() => read3mfPicture(claiming(20))).toThrow("invalid zip data");
  });
});

const glb = (gltf: object, bin: Uint8Array) => {
  let json = strToU8(JSON.stringify(gltf));
  const padded = new Uint8Array(Math.ceil(json.length / 4) * 4).fill(0x20);
  padded.set(json);
  json = padded;
  const bytes = new Uint8Array(12 + 8 + json.length + 8 + bin.length);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, bytes.length, true);
  view.setUint32(12, json.length, true);
  view.setUint32(16, 0x4e4f534a, true);
  bytes.set(json, 20);
  view.setUint32(20 + json.length, bin.length, true);
  view.setUint32(24 + json.length, 0x004e4942, true);
  bytes.set(bin, 28 + json.length);
  return bytes;
};

describe("readGlb", () => {
  const bin = new Uint8Array(new Float32Array(TRIANGLE).buffer);
  const gltf = (primitive: object) => ({
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, translation: [0, 5, 0] }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, ...primitive }] }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3" }],
    bufferViews: [{ byteLength: bin.length }],
    materials: [
      { pbrMetallicRoughness: { baseColorFactor: [1, 0.2140411, 0, 1] } },
    ],
  });

  it("reads placed geometry and turns linear colors into screen colors", () => {
    const scene = readModelFile("lamp.GLB", glb(gltf({ material: 0 }), bin));

    expect(corners(scene)).toEqual([[0, 5, 0, 10, 5, 0, 0, 15, 0]]);
    expect(scene.meshes[0]!.color).toBe("#ff7f00");
    expect(scene).toMatchObject({ unit: null, up: "y" });
  });

  it("checks triangle counts before reading, so huge counts stop early", () => {
    const huge = gltf({});
    huge.accessors[0]!.count = 30_000_000;
    expect(() => checkGlbSize(glb(huge, bin))).toThrow("too many triangles");
    expect(() => readGlb(glb(huge, bin))).toThrow("too many triangles");

    // A strip draws one triangle per corner after the first two.
    const strip = gltf({ mode: 5 });
    strip.accessors[0]!.count = 6_000_000;
    expect(() => checkGlbSize(glb(strip, bin))).toThrow("too many triangles");
    expect(() => checkGlbSize(glb(gltf({ mode: 5 }), bin))).not.toThrow();
    // The card picture would leave strips out, so it refuses them.
    expect(() => readGlb(glb(gltf({ mode: 5 }), bin))).toThrow("can't read");

    // Instancing draws the mesh once per entry.
    const instanced = gltf({});
    Object.assign(instanced.nodes[0]!, {
      extensions: {
        EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 1 } },
      },
    });
    instanced.accessors.push({ ...instanced.accessors[0]!, count: 6_000_000 });
    expect(() => checkGlbSize(glb(instanced, bin))).toThrow(
      "too many triangles",
    );
    // The card picture can't draw the copies, so it refuses the file.
    instanced.accessors[1]!.count = 2;
    expect(() => readGlb(glb(instanced, bin))).toThrow("can't read");
  });

  it("stops at too many placed parts, even with no triangles", () => {
    // Every node lists the next one 4 times: 4^40 visits without a limit.
    const shared = {
      ...gltf({}),
      nodes: Array.from({ length: 40 }, (_, i) => ({
        children: [i + 1, i + 1, i + 1, i + 1],
      })),
    };
    expect(() => checkGlbSize(glb(shared, bin))).toThrow("too many parts");
    expect(() => readGlb(glb(shared, bin))).toThrow("too many parts");
  });

  it("refuses nodes nested past what it checks", () => {
    // A mesh 70 nodes deep would otherwise skip the triangle limit.
    const deep = gltf({});
    deep.nodes = Array.from({ length: 70 }, (_, i) =>
      i < 69 ? { children: [i + 1] } : { mesh: 0, translation: [0, 0, 0] },
    ) as typeof deep.nodes;
    expect(() => checkGlbSize(glb(deep, bin))).toThrow("too deeply");
    expect(() => readGlb(glb(deep, bin))).toThrow("too deeply");
  });

  it("refuses buffers it would read as noise", () => {
    const meshopt = gltf({});
    Object.assign(meshopt.bufferViews[0]!, {
      extensions: { EXT_meshopt_compression: { buffer: 0 } },
    });
    expect(() => readGlb(glb(meshopt, bin))).toThrow("can't read");

    const outside = gltf({});
    Object.assign(outside.bufferViews[0]!, { buffer: 1 });
    expect(() => readGlb(glb(outside, bin))).toThrow("can't read");
  });

  it("refuses Draco-compressed meshes", () => {
    const compressed = gltf({
      extensions: { KHR_draco_mesh_compression: { bufferView: 0 } },
    });
    expect(() => readGlb(glb(compressed, bin))).toThrow("compressed");
  });
});
