import { RotateCcw } from "lucide-react";
import { useEffect, useRef, useState, type RefObject } from "react";
import {
  ACESFilmicToneMapping,
  Box3,
  BufferAttribute,
  BufferGeometry,
  DirectionalLight,
  DoubleSide,
  GridHelper,
  Group,
  HemisphereLight,
  LoadingManager,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  Scene,
  Sphere,
  Texture,
  Vector3,
  WebGLRenderer,
} from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import {
  ModelTooBigError,
  checkGlbSize,
  type ModelScene,
} from "@staaash/config/model-files";

import { Button } from "@staaash/ui/components/button";
import { Spinner } from "@staaash/ui/components/spinner";
import { cn } from "@staaash/ui/utils";

// Past this a phone runs out of memory before the model shows.
const MAX_BYTES = 256 * 1024 * 1024;
// Plain filament grey for files that carry no color, like every STL.
const UNCOLORED = "#c9ccd1";
const VIEW_DIRECTION = new Vector3(0.62, 0.55, 0.78).normalize();
// A touch that starts this close to a side moves to the next file.
const EDGE = 28;
const SWIPE = 60;

const FAILED = {
  unreadable:
    "Staaash could not read this model. Download the file to open it in another app.",
  "too-big":
    "This model is too big to show here. Download the file to open it in another app.",
  "no-3d":
    "This browser cannot show 3D models. Download the file to open it in another app.",
};

type Status =
  | { state: "loading" }
  | { state: "ready"; size: Vector3 | null; plates: string[] }
  | { state: "failed"; reason: keyof typeof FAILED };

class ModelReadError extends Error {
  constructor(readonly reason: keyof typeof FAILED) {
    super(reason);
  }
}

type Model = {
  /** One group per build plate, Y up. */
  plates: Group[];
  plateNames: string[];
  millimetres: boolean;
};

const readInWorker = (name: string, bytes: ArrayBuffer, signal: AbortSignal) =>
  new Promise<ModelScene>((resolve, reject) => {
    const worker = new Worker(new URL("./model-reader.ts", import.meta.url), {
      type: "module",
    });
    const finish = () => {
      worker.terminate();
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      finish();
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    worker.onmessage = ({
      data,
    }: MessageEvent<
      { scene: ModelScene } | { failed: "too-big" | "unreadable" }
    >) => {
      finish();
      if ("scene" in data) resolve(data.scene);
      else reject(new ModelReadError(data.failed));
    };
    worker.onerror = () => {
      finish();
      reject(new ModelReadError("unreadable"));
    };
    worker.postMessage({ name, bytes }, [bytes]);
  });

/** Meshes per plate, standing as the slicer placed them. */
function buildModel(scene: ModelScene): Model {
  const plates = scene.plates.map(() => new Group());
  const attributes = new Map<Float32Array, BufferAttribute>();
  const materials = new Map<string, MeshStandardMaterial>();
  for (const mesh of scene.meshes) {
    const geometry = new BufferGeometry();
    let position = attributes.get(mesh.positions);
    if (!position) {
      position = new BufferAttribute(mesh.positions, 3);
      attributes.set(mesh.positions, position);
    }
    geometry.setAttribute("position", position);
    if (mesh.indices) geometry.setIndex(new BufferAttribute(mesh.indices, 1));
    const color = mesh.color ?? UNCOLORED;
    let material = materials.get(color);
    if (!material) {
      material = new MeshStandardMaterial({
        color,
        roughness: 0.62,
        metalness: 0,
        // Faces as they will print, like a slicer shows them. Stored normals
        // are often blank or smeared across sharp edges, so none are used.
        flatShading: true,
        // Downloaded meshes often have faces pointing inward.
        side: DoubleSide,
      });
      materials.set(color, material);
    }
    plates[mesh.plate]?.add(new Mesh(geometry, material));
  }
  // Slicers and CAD tools save Z up; three.js draws Y up.
  if (scene.up === "z") {
    for (const plate of plates) plate.rotation.x = -Math.PI / 2;
  }
  return {
    plates,
    plateNames: scene.plates,
    millimetres: scene.unit === "mm",
  };
}

async function readModel(
  name: string,
  bytes: ArrayBuffer,
  signal: AbortSignal,
): Promise<Model> {
  if (/\.glb$/i.test(name)) {
    try {
      checkGlbSize(new Uint8Array(bytes));
    } catch (error) {
      throw new ModelReadError(
        error instanceof ModelTooBigError ? "too-big" : "unreadable",
      );
    }
    // GLB carries its own materials and textures, so it shows as saved.
    // Files may point at images on other servers; opening a shared model
    // must not tell them who looked. Only data inside the file loads.
    const manager = new LoadingManager();
    manager.setURLModifier((url) =>
      /^(data|blob):/.test(url) ? url : "data:,",
    );
    const gltf = await new GLTFLoader(manager)
      .parseAsync(bytes, "")
      .catch(() => {
        throw new ModelReadError("unreadable");
      });
    const plate = new Group();
    plate.add(gltf.scene);
    return { plates: [plate], plateNames: ["Plate 1"], millimetres: false };
  }
  return buildModel(await readInWorker(name, bytes, signal));
}

/**
 * A touch that starts at a side and moves sideways goes to the next or
 * previous file. It is caught before the canvas sees it, so turning the
 * model never starts.
 */
function useEdgeSwipe(
  rootRef: RefObject<HTMLDivElement | null>,
  onEdgeSwipe: ((direction: "next" | "previous") => void) | undefined,
) {
  const swipeRef = useRef(onEdgeSwipe);
  swipeRef.current = onEdgeSwipe;
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    let start: { x: number; id: number } | null = null;
    const onDown = (event: PointerEvent) => {
      if (event.pointerType !== "touch" || !swipeRef.current) return;
      const { left, right } = root.getBoundingClientRect();
      if (event.clientX - left > EDGE && right - event.clientX > EDGE) return;
      start = { x: event.clientX, id: event.pointerId };
      event.stopPropagation();
    };
    const onUp = (event: PointerEvent) => {
      if (start?.id !== event.pointerId) return;
      const dx = event.clientX - start.x;
      start = null;
      if (Math.abs(dx) > SWIPE)
        swipeRef.current?.(dx < 0 ? "next" : "previous");
    };
    const onCancel = () => {
      start = null;
    };
    root.addEventListener("pointerdown", onDown, { capture: true });
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    return () => {
      root.removeEventListener("pointerdown", onDown, { capture: true });
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
    };
  }, []);
}

const mm = (value: number) =>
  value < 10 ? value.toFixed(1).replace(/\.0$/, "") : Math.round(value);

/** The model's size, how to move it, and the way back to the first view. */
function ViewFooter({
  size,
  touched,
  onReset,
}: {
  size: Vector3 | null;
  touched: boolean;
  onReset: () => void;
}) {
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-end justify-between gap-3">
      <div className="grid gap-0.5 text-label text-white/80">
        {size ? (
          <span className="text-body font-medium text-white tabular-nums">
            {mm(size.x)} × {mm(size.z)} × {mm(size.y)} mm
          </span>
        ) : null}
        <span
          className={cn(
            "transition-opacity duration-300 motion-reduce:transition-none",
            touched && "opacity-0",
          )}
        >
          <span className="[@media(pointer:coarse)]:hidden">
            Drag to turn, scroll to zoom
          </span>
          <span className="[@media(pointer:fine)]:hidden">
            Drag to turn, pinch to zoom
          </span>
        </span>
      </div>
      <Button
        className="pointer-events-auto"
        size="sm"
        variant="media"
        onClick={onReset}
      >
        <RotateCcw aria-hidden />
        Reset view
      </Button>
    </div>
  );
}

/**
 * A 3D model on a build plate: drag to turn, scroll or pinch to zoom.
 * Slicer projects with several plates show one at a time. On phones a
 * swipe in from a side moves between files, since a drag turns the model.
 */
export default function ModelViewer({
  contentHref,
  name,
  onEdgeSwipe,
}: {
  contentHref: string;
  name: string;
  onEdgeSwipe?: (direction: "next" | "previous") => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const resetRef = useRef<() => void>(() => {});
  const showPlateRef = useRef<(index: number) => void>(() => {});
  const [status, setStatus] = useState<Status>({ state: "loading" });
  const [plate, setPlate] = useState(0);
  const [touched, setTouched] = useState(false);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const abort = new AbortController();
    let teardown = () => {};

    const show = (model: Model) => {
      let renderer: WebGLRenderer;
      try {
        renderer = new WebGLRenderer({ antialias: true, alpha: true });
      } catch {
        setStatus({ state: "failed", reason: "no-3d" });
        return;
      }
      renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
      renderer.toneMapping = ACESFilmicToneMapping;
      renderer.domElement.className = "size-full outline-none";
      stage.append(renderer.domElement);

      const scene = new Scene();
      const holder = new Group();
      holder.add(...model.plates);
      scene.add(holder);
      scene.add(new HemisphereLight(0xffffff, 0x5b5a58, 1.5));
      const key = new DirectionalLight(0xfff6ec, 2.4);
      const rim = new DirectionalLight(0xdfe8ff, 0.9);
      scene.add(key, rim);

      const camera = new PerspectiveCamera(32, 1);
      const controls = new OrbitControls(camera, renderer.domElement);
      controls.enableDamping = true;
      // Settles in about 100 frames instead of 225; the default keeps
      // drawing for seconds after the motion stops being visible.
      controls.dampingFactor = 0.1;
      controls.addEventListener("start", () => setTouched(true));
      // Draw only when the view changes; while it eases to a stop, each
      // update reports another change and asks for the next frame.
      let pending = 0;
      const draw = () => {
        pending = 0;
        controls.update();
        renderer.render(scene, camera);
      };
      const redraw = () => {
        pending ||= requestAnimationFrame(draw);
      };
      controls.addEventListener("change", redraw);

      let sphere = new Sphere();
      const frame = () => {
        const reach = sphere.radius || 1;
        const fit = reach / Math.sin((camera.fov * Math.PI) / 360);
        // Narrow screens fit by width, not height.
        const distance = (fit * 1.15) / Math.min(1, camera.aspect);
        camera.position
          .copy(sphere.center)
          .addScaledVector(VIEW_DIRECTION, distance);
        controls.target.copy(sphere.center);
        controls.update();
      };
      resetRef.current = frame;

      let grid: GridHelper | null = null;
      const showPlate = (index: number) => {
        model.plates.forEach((group, i) => {
          group.visible = i === index;
        });
        const group = model.plates[index]!;
        holder.position.set(0, 0, 0);
        holder.updateMatrixWorld(true);
        const box = new Box3().setFromObject(group);
        if (box.isEmpty())
          box.set(new Vector3(-1, 0, -1), new Vector3(1, 1, 1));
        const center = box.getCenter(new Vector3());
        holder.position.set(-center.x, -box.min.y, -center.z);
        box.translate(holder.position);
        const size = box.getSize(new Vector3());
        sphere = box.getBoundingSphere(new Sphere());
        const reach = sphere.radius || 1;

        // Build plate a little wider than the model. Print files get 10 mm
        // squares so the size reads at a glance.
        if (grid) {
          scene.remove(grid);
          grid.geometry.dispose();
          for (const material of [grid.material].flat()) material.dispose();
        }
        const footprint = Math.max(size.x, size.z) * 1.7;
        const width = model.millimetres
          ? Math.max(40, Math.ceil(footprint / 20) * 20)
          : footprint;
        // One stray far-off triangle can make a huge plate; past this many
        // squares the grid would cost more memory than the model.
        const squares = model.millimetres ? width / 10 : 10;
        grid = new GridHelper(
          width,
          squares <= 400 ? squares : 10,
          0xffffff,
          0xffffff,
        );
        for (const material of [grid.material].flat()) {
          material.transparent = true;
          material.opacity = 0.14;
          material.depthWrite = false;
        }
        scene.add(grid);
        key.position.set(reach * 1.2, reach * 2.4, reach * 1.4);
        rim.position.set(-reach * 1.5, reach, -reach * 1.2);
        camera.near = reach / 50;
        camera.far = reach * 40;
        camera.updateProjectionMatrix();
        controls.minDistance = reach * 0.6;
        controls.maxDistance = reach * 8;
        frame();
        redraw();
        setStatus({
          state: "ready",
          size: model.millimetres ? size : null,
          plates: model.plateNames,
        });
      };
      showPlateRef.current = showPlate;

      const resize = () => {
        const { clientWidth: width, clientHeight: height } = stage;
        if (!width || !height) return;
        renderer.setSize(width, height, false);
        camera.aspect = width / height;
        camera.updateProjectionMatrix();
        redraw();
      };
      const observer = new ResizeObserver(resize);
      observer.observe(stage);
      resize();
      showPlate(0);

      teardown = () => {
        observer.disconnect();
        cancelAnimationFrame(pending);
        controls.dispose();
        scene.traverse((child) => {
          if (!(child instanceof Mesh || child instanceof GridHelper)) return;
          child.geometry.dispose();
          for (const material of [child.material].flat()) {
            for (const value of Object.values(material)) {
              if (value instanceof Texture) value.dispose();
            }
            material.dispose();
          }
        });
        renderer.dispose();
        // Browsers keep only about 16 live 3D canvases; give this one back.
        renderer.forceContextLoss();
        renderer.domElement.remove();
      };
    };

    (async () => {
      const response = await fetch(contentHref, { signal: abort.signal });
      if (!response.ok) throw new Error(String(response.status));
      if (Number(response.headers.get("content-length")) > MAX_BYTES) {
        throw new ModelReadError("too-big");
      }
      const bytes = await response.arrayBuffer();
      const model = await readModel(name, bytes, abort.signal);
      if (!abort.signal.aborted) show(model);
    })().catch((error: unknown) => {
      if (abort.signal.aborted) return;
      setStatus({
        state: "failed",
        reason: error instanceof ModelReadError ? error.reason : "unreadable",
      });
    });

    return () => {
      abort.abort();
      teardown();
    };
  }, [contentHref, name]);

  useEdgeSwipe(rootRef, onEdgeSwipe);

  return (
    <div className="relative size-full touch-none" ref={rootRef}>
      <div className="absolute inset-0" ref={stageRef} />
      {status.state === "loading" ? (
        <div className="absolute inset-0 grid place-items-center">
          <Spinner aria-label="Opening model" className="size-6 text-white" />
        </div>
      ) : null}
      {status.state === "failed" ? (
        <div className="absolute inset-0 grid place-items-center p-6">
          <p className="max-w-sm text-center text-body text-white/80">
            {FAILED[status.reason]}
          </p>
        </div>
      ) : null}
      {status.state === "ready" && status.plates.length > 1 ? (
        <div
          aria-label="Build plates"
          className="absolute inset-x-0 top-0 flex gap-1 overflow-x-auto"
          role="group"
        >
          {status.plates.map((label, index) => (
            <Button
              aria-pressed={index === plate}
              className="shrink-0"
              key={index}
              size="sm"
              variant="media"
              onClick={() => {
                setPlate(index);
                showPlateRef.current(index);
              }}
            >
              {label}
            </Button>
          ))}
        </div>
      ) : null}
      {status.state === "ready" ? (
        <ViewFooter
          size={status.size}
          touched={touched}
          onReset={() => resetRef.current()}
        />
      ) : null}
    </div>
  );
}
