// The /campus 3D view's renderer (PLAN-2026-12-17-campus-live-location.md §2.3 / §2.3.1).
//
// Imported only by components/campus-scene-3d.tsx, which the page loads with
// next/dynamic({ ssr: false }) when the viewer taps 3D -- so `three` and the
// 3.7 MB model never reach the home screen or a 2D-only visit.
//
// Budget for the target phone (荣耀 9X, Mali-G52 MP6, 1080x2340 at DPR 3):
// - WebGL 2, no antialias, no shadows, no post-processing, drawing buffer at
//   <= 1.25 device px per CSS px on a phone (the panel's DPR 3 would be 5.8x
//   the fragments).
// - The model's PBR materials become Lambert: per-pixel cost is what a
//   Mali-G52 runs out of, and a campus seen from above does not need
//   metal/roughness.
// - On-demand rendering: a frame is drawn for an OrbitControls drag or its
//   damping, a fly, a resize, new data, or the marker's ~10 fps breath while
//   the fix is live, the page visible and the halo inside the view. A still
//   scene draws nothing.
// - The model is fetched with a plain AbortController (Chrome 66+), not
//   through three's LoadingManager: its abort() reaches the request only via
//   AbortSignal.any() (Chrome 116), which the 荣耀 9X's Chrome 74 WebView lacks.
// - dispose() returns everything: animation frame, timers, listeners,
//   controls, Draco workers, every geometry / material / texture, the
//   renderer and its context.

import * as THREE from "three";
import { DRACOLoader } from "three/examples/jsm/loaders/DRACOLoader.js";
import { GLTFLoader, type GLTF } from "three/examples/jsm/loaders/GLTFLoader.js";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { sampleElevation, type CampusMapData, type LocationFreshness } from "@/domain/campus-location";
import {
  PULSE_3D_FRAME_MS,
  boundsOfPoints,
  campusSunPosition,
  easeInOutCubic,
  fitOrbitRadius,
  focusPoint,
  lerpAngle,
  markerAppearance,
  orbitOffset,
  pulsePhase,
  rendererPixelRatio,
  sceneLighting,
  spriteScaleForPixels,
  sunDirectionInScene,
  type CampusFocusId,
} from "@/features/campus/campus-ui";
import { supportsWebGL2 } from "@/features/campus/webgl-support";

export const CAMPUS_GLB_URL = "/campus/hitwh-campus-v1.glb";
/** Self-hosted (PLAN §1): an explicit pair, so there is no fallback request for a draco_decoder.js that is not there. */
const DRACO_DECODER = { js: "/campus/draco/draco_wasm_wrapper.js", wasm: "/campus/draco/draco_decoder.wasm" };

const FOV_DEG = 45;
const NEAR_M = 3;
const FAR_M = 9000;
const MIN_DISTANCE_M = 50;
const MAX_DISTANCE_M = 2600;
const FOCUS_DISTANCE_M = 380;
const FOCUS_POLAR = 0.95;
const OVERVIEW_POLAR = 0.72;
const FLY_MS = 1300;
const INTRO_MS = 1800;
const ZOOM_MS = 450;
const LIGHTING_REFRESH_MS = 5 * 60_000;
const PROGRESS_THROTTLE_MS = 120;
const TRAIL_LIFT_M = 1.5;
const TRAIL_WIDTH_M = 4;
const ACCENT = 0x00948c;
const ACCENT_MUTED = 0x8a949c;
const MARKER_PX = 30;
const LABEL_PX = 26;
const HIDDEN_LANDMARKS = new Set(["axis"]);

export type SceneFailure = "unsupported" | "context-lost" | "load-failed";

export type Scene3DMarker = {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly accuracyM: number | null;
  readonly freshness: LocationFreshness;
};

export type Scene3DInput = {
  readonly marker: Scene3DMarker | null;
  readonly trail: ReadonlyArray<readonly [number, number, number]>;
};

export type Scene3DCallbacks = {
  readonly onProgress: (loaded: number, total: number | null) => void;
  readonly onDecoding: () => void;
  readonly onReady: () => void;
  readonly onFailure: (reason: SceneFailure) => void;
};

type Orbit = { readonly target: THREE.Vector3; readonly radius: number; readonly polar: number; readonly azimuth: number };

type Label = { readonly sprite: THREE.Sprite; readonly aspect: number; readonly world: THREE.Vector3; readonly priority: number };

const TEXTURE_KEYS = ["map", "alphaMap", "aoMap", "bumpMap", "displacementMap", "emissiveMap", "envMap", "lightMap", "metalnessMap", "normalMap", "roughnessMap", "specularMap"] as const;

/** Lambert in place of the model's PBR: same colour, texture, alpha and sidedness at a fraction of the fragment cost. */
function toLambert(material: THREE.Material, cache: Map<THREE.Material, THREE.Material>): THREE.Material {
  const known = cache.get(material);
  if (known) return known;
  if (!(material instanceof THREE.MeshStandardMaterial)) {
    cache.set(material, material);
    return material;
  }
  const lambert = new THREE.MeshLambertMaterial({
    name: material.name,
    color: material.color,
    map: material.map,
    alphaMap: material.alphaMap,
    emissive: material.emissive,
    emissiveMap: material.emissiveMap,
    emissiveIntensity: material.emissiveIntensity,
    transparent: material.transparent,
    opacity: material.opacity,
    alphaTest: material.alphaTest,
    side: material.side,
    vertexColors: material.vertexColors,
    depthWrite: material.depthWrite,
    depthTest: material.depthTest,
  });
  // Maps the Lambert material does not carry over would otherwise sit in memory unused.
  const kept = new Set<THREE.Texture | null>([lambert.map, lambert.alphaMap, lambert.emissiveMap]);
  for (const key of ["normalMap", "roughnessMap", "metalnessMap", "aoMap", "bumpMap", "displacementMap", "lightMap", "envMap"] as const) {
    const texture = material[key];
    if (texture && !kept.has(texture)) texture.dispose();
  }
  material.dispose();
  cache.set(material, lambert);
  return lambert;
}

function closeImage(texture: THREE.Texture) {
  const data = (texture.source as { data?: unknown } | undefined)?.data as { close?: () => void } | undefined;
  if (data && typeof data.close === "function") data.close();
}

/** Frees every GPU-backed object under `root`: geometries, materials, their textures, instancing buffers. */
function disposeTree(root: THREE.Object3D) {
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  const textures = new Set<THREE.Texture>();
  root.traverse((object) => {
    const mesh = object as Partial<THREE.Mesh> & { isInstancedMesh?: boolean };
    if (mesh.geometry) geometries.add(mesh.geometry);
    const material = mesh.material;
    if (material) for (const entry of Array.isArray(material) ? material : [material]) materials.add(entry);
    if (mesh.isInstancedMesh) (object as THREE.InstancedMesh).dispose();
  });
  for (const material of materials) {
    const record = material as unknown as Record<string, unknown>;
    for (const key of TEXTURE_KEYS) {
      const value = record[key];
      if (value instanceof THREE.Texture) textures.add(value);
    }
    material.dispose();
  }
  for (const texture of textures) {
    texture.dispose();
    closeImage(texture);
  }
  for (const geometry of geometries) geometry.dispose();
}

function makeCanvas(width: number, height: number): [HTMLCanvasElement, CanvasRenderingContext2D] | null {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  return ctx ? [canvas, ctx] : null;
}

function canvasTexture(canvas: HTMLCanvasElement): THREE.CanvasTexture {
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  return texture;
}

function roundedRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  // CanvasRenderingContext2D.roundRect is Chrome 99+; arcTo is everywhere.
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/** A name tag that stays LABEL_PX tall on screen at any distance. */
function makeLabel(text: string, fontFamily: string): { sprite: THREE.Sprite; aspect: number } | null {
  const fontPx = 30;
  const font = `700 ${fontPx}px ${fontFamily}`;
  const probe = makeCanvas(4, 4);
  if (!probe) return null;
  probe[1].font = font;
  const width = Math.ceil(probe[1].measureText(text).width + 32);
  const height = 50;
  const made = makeCanvas(width, height);
  if (!made) return null;
  const [canvas, ctx] = made;
  roundedRect(ctx, 2, 2, width - 4, height - 4, 14);
  ctx.fillStyle = "rgba(255, 255, 255, 0.94)";
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = "#00948c";
  ctx.stroke();
  ctx.font = font;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = "#004e4d";
  ctx.fillText(text, width / 2, height / 2 + 1);
  const material = new THREE.SpriteMaterial({ map: canvasTexture(canvas), transparent: true, depthTest: false, depthWrite: false, sizeAttenuation: false });
  const sprite = new THREE.Sprite(material);
  sprite.center.set(0.5, 0);
  sprite.renderOrder = 40;
  return { sprite, aspect: width / height };
}

function makeDotTexture(fill: string): THREE.CanvasTexture | null {
  const made = makeCanvas(64, 64);
  if (!made) return null;
  const [canvas, ctx] = made;
  ctx.beginPath();
  ctx.arc(32, 32, 29, 0, Math.PI * 2);
  ctx.fillStyle = "#ffffff";
  ctx.fill();
  ctx.beginPath();
  ctx.arc(32, 32, 20, 0, Math.PI * 2);
  ctx.fillStyle = fill;
  ctx.fill();
  return canvasTexture(canvas);
}

function makeHaloTexture(): THREE.CanvasTexture | null {
  const made = makeCanvas(64, 64);
  if (!made) return null;
  const [canvas, ctx] = made;
  const gradient = ctx.createRadialGradient(32, 32, 8, 32, 32, 31);
  gradient.addColorStop(0, "rgba(0, 148, 140, 0.9)");
  gradient.addColorStop(1, "rgba(0, 148, 140, 0)");
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 64, 64);
  return canvasTexture(canvas);
}

/** A flat ribbon over the path, `width` metres wide, lifted `lift` metres above each point's ground. */
function buildRibbon(points: ReadonlyArray<readonly [number, number, number]>, width: number, lift: number): THREE.BufferGeometry {
  const count = points.length;
  const positions = new Float32Array(count * 2 * 3);
  const indices: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const point = points[i]!;
    const before = points[Math.max(0, i - 1)]!;
    const after = points[Math.min(count - 1, i + 1)]!;
    // Scene space: (x, z, -y). Tangent in the ground plane.
    let tx = after[0] - before[0];
    let tz = -(after[1] - before[1]);
    const length = Math.hypot(tx, tz) || 1;
    tx /= length;
    tz /= length;
    const nx = -tz * (width / 2);
    const nz = tx * (width / 2);
    const x = point[0];
    const y = point[2] + lift;
    const z = -point[1];
    positions.set([x + nx, y, z + nz, x - nx, y, z - nz], i * 6);
    if (i < count - 1) {
      const a = i * 2;
      indices.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  return geometry;
}

export class CampusScene3DEngine {
  private readonly container: HTMLElement;
  private readonly map: CampusMapData;
  private readonly callbacks: Scene3DCallbacks;
  private input: Scene3DInput = { marker: null, trail: [] };

  private renderer: THREE.WebGLRenderer | null = null;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(FOV_DEG, 1, NEAR_M, FAR_M);
  private controls: OrbitControls | null = null;
  private readonly hemisphere = new THREE.HemisphereLight();
  private readonly sun = new THREE.DirectionalLight();
  private readonly fog = new THREE.Fog(0xffffff, 1000, 6000);
  private download: AbortController | null = null;
  private draco: DRACOLoader | null = null;

  private readonly markerGroup = new THREE.Group();
  private readonly beam: THREE.Mesh<THREE.CylinderGeometry, THREE.MeshBasicMaterial>;
  private readonly disc: THREE.Mesh<THREE.CircleGeometry, THREE.MeshBasicMaterial>;
  private readonly ring: THREE.Mesh<THREE.RingGeometry, THREE.MeshBasicMaterial>;
  private dot: THREE.Sprite | null = null;
  private halo: THREE.Sprite | null = null;
  private trailGroup: THREE.Group | null = null;
  private readonly labelGroup = new THREE.Group();
  private labels: Label[] = [];

  private width = 0;
  private height = 0;
  private frame = 0;
  private heartbeat = 0;
  private lightingTimer = 0;
  private fly: { readonly from: Orbit; readonly to: Orbit; readonly start: number; readonly duration: number } | null = null;
  private ready = false;
  private following = true;
  private centredOnMarker = false;
  private pendingFocus: CampusFocusId | null = null;
  private failed = false;
  private disposed = false;
  private lastProgressAt = 0;
  private resizeObserver: ResizeObserver | null = null;
  private readonly reducedMotion: MediaQueryList | null;
  private readonly coarsePointer: boolean;
  private readonly fontFamily: string;
  private readonly scratch = new THREE.Vector3();
  private readonly frustum = new THREE.Frustum();
  private readonly frustumMatrix = new THREE.Matrix4();
  private readonly haloBounds = new THREE.Sphere();

  constructor(container: HTMLElement, map: CampusMapData, callbacks: Scene3DCallbacks) {
    this.container = container;
    this.map = map;
    this.callbacks = callbacks;
    this.reducedMotion = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
    this.coarsePointer = typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
    this.fontFamily = window.getComputedStyle(container).fontFamily || "sans-serif";

    this.beam = new THREE.Mesh(
      new THREE.CylinderGeometry(1, 1, 1, 10, 1, true),
      new THREE.MeshBasicMaterial({ color: ACCENT, transparent: true, opacity: 0.55, depthTest: false, depthWrite: false, fog: false }),
    );
    this.disc = new THREE.Mesh(
      new THREE.CircleGeometry(1, 48),
      new THREE.MeshBasicMaterial({ color: ACCENT, transparent: true, opacity: 0.16, depthTest: false, depthWrite: false, side: THREE.DoubleSide, fog: false }),
    );
    this.ring = new THREE.Mesh(
      new THREE.RingGeometry(0.94, 1, 64),
      new THREE.MeshBasicMaterial({ color: ACCENT, transparent: true, opacity: 0.7, depthTest: false, depthWrite: false, side: THREE.DoubleSide, fog: false }),
    );
  }

  // -------------------------------------------------------------------------
  // Lifecycle.

  start(): void {
    if (this.disposed) return;
    if (!supportsWebGL2()) {
      this.fail("unsupported");
      return;
    }
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: false, alpha: false, powerPreference: "default", stencil: false, preserveDrawingBuffer: false });
    } catch {
      this.fail("unsupported");
      return;
    }
    this.renderer = renderer;
    renderer.shadowMap.enabled = false;
    const canvas = renderer.domElement;
    canvas.style.display = "block";
    canvas.style.width = "100%";
    canvas.style.height = "100%";
    canvas.style.touchAction = "none";
    canvas.setAttribute("aria-label", "威海校区立体实景");
    canvas.setAttribute("role", "img");
    canvas.addEventListener("webglcontextlost", this.onContextLost);
    this.container.appendChild(canvas);

    this.scene.fog = this.fog;
    this.scene.background = new THREE.Color();
    this.scene.add(this.hemisphere, this.sun, this.sun.target);
    this.applyLighting();

    this.buildMarker();
    this.buildLabels();
    this.scene.add(this.markerGroup);
    this.markerGroup.visible = false;

    const controls = new OrbitControls(this.camera, canvas);
    controls.enableDamping = true;
    controls.dampingFactor = 0.12;
    controls.screenSpacePanning = false;
    controls.minDistance = MIN_DISTANCE_M;
    controls.maxDistance = MAX_DISTANCE_M;
    controls.minPolarAngle = 0.12;
    controls.maxPolarAngle = THREE.MathUtils.degToRad(78);
    controls.rotateSpeed = 0.6;
    controls.touches = { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN };
    controls.addEventListener("change", this.requestRender);
    controls.addEventListener("start", this.onControlsStart);
    this.controls = controls;

    // Opening shot: the whole campus from high up, while the model streams in.
    this.setOrbit(this.overviewOrbit(1.3, 0.55));

    this.resizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(() => this.resize()) : null;
    this.resizeObserver?.observe(this.container);
    if (!this.resizeObserver) window.addEventListener("resize", this.onWindowResize);
    document.addEventListener("visibilitychange", this.onVisibility);
    this.reducedMotion?.addEventListener?.("change", this.onVisibility);
    this.lightingTimer = window.setInterval(() => {
      this.applyLighting();
      this.requestRender();
    }, LIGHTING_REFRESH_MS);
    this.resize();
    this.requestRender();
    void this.load();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.frame) window.cancelAnimationFrame(this.frame);
    this.frame = 0;
    if (this.heartbeat) window.clearInterval(this.heartbeat);
    this.heartbeat = 0;
    if (this.lightingTimer) window.clearInterval(this.lightingTimer);
    this.lightingTimer = 0;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    window.removeEventListener("resize", this.onWindowResize);
    document.removeEventListener("visibilitychange", this.onVisibility);
    this.reducedMotion?.removeEventListener?.("change", this.onVisibility);
    // Stops a model download still in flight, on every WebView this page supports.
    this.download?.abort();
    this.download = null;
    if (this.controls) {
      this.controls.removeEventListener("change", this.requestRender);
      this.controls.removeEventListener("start", this.onControlsStart);
      this.controls.dispose();
      this.controls = null;
    }
    // Stops decoder workers already running, so a switch back to 2D mid-decode
    // does not keep both cores busy. Workers created after this point (the
    // decoder WASM was still being fetched) are ended by load()'s `finally`.
    this.draco?.dispose();
    this.draco = null;
    disposeTree(this.scene);
    this.scene.clear();
    // Built in the constructor: when start() returned early they never reached the scene.
    for (const mesh of [this.beam, this.disc, this.ring]) {
      mesh.geometry.dispose();
      mesh.material.dispose();
    }
    this.sun.dispose();
    this.hemisphere.dispose();
    this.labels = [];
    const renderer = this.renderer;
    if (renderer) {
      const canvas = renderer.domElement;
      canvas.removeEventListener("webglcontextlost", this.onContextLost);
      renderer.renderLists.dispose();
      renderer.dispose();
      // Hands the context back now rather than at GC: an old phone keeps very few alive.
      renderer.forceContextLoss();
      canvas.remove();
      this.renderer = null;
    }
  }

  private fail(reason: SceneFailure): void {
    if (this.failed || this.disposed) return;
    this.failed = true;
    this.callbacks.onFailure(reason);
  }

  private onContextLost = (event: Event) => {
    event.preventDefault();
    this.fail("context-lost");
  };

  private async load(): Promise<void> {
    const controller = new AbortController();
    this.download = controller;
    const draco = new DRACOLoader();
    draco.setDecoderPath(DRACO_DECODER);
    // Two decoder workers, not four: each holds its own copy of the WASM heap.
    draco.setWorkerLimit(2);
    this.draco = draco;
    const loader = new GLTFLoader();
    loader.setDRACOLoader(draco);

    let gltf: GLTF;
    try {
      const buffer = await this.fetchModel(controller.signal);
      if (this.disposed) return;
      this.callbacks.onProgress(buffer.byteLength, buffer.byteLength);
      this.callbacks.onDecoding();
      // The GLB is self-contained (one embedded buffer, every image inline): no base path to resolve against.
      gltf = await loader.parseAsync(buffer, "");
    } catch {
      if (!this.disposed) this.fail("load-failed");
      return;
    } finally {
      // Decoded, failed, or left mid-way for 2D: the decoder workers, their
      // WASM heaps and the worker's Blob URL go now, whichever way this ended.
      draco.dispose();
      if (this.draco === draco) this.draco = null;
      if (this.download === controller) this.download = null;
    }
    if (this.disposed) {
      disposeTree(gltf.scene);
      return;
    }
    this.prepareModel(gltf.scene);
    this.scene.add(gltf.scene);
    this.ready = true;
    this.labelGroup.visible = true;
    this.callbacks.onReady();
    this.rebuildTrail();
    this.syncMarker();
    this.updateHeartbeat();

    if (this.pendingFocus) {
      const target = this.pendingFocus;
      this.pendingFocus = null;
      this.focus(target);
    } else {
      const marker = this.input.marker;
      this.centredOnMarker = marker !== null;
      this.following = true;
      this.flyTo(marker ? this.orbitAt(marker.x, marker.y, marker.z, FOCUS_DISTANCE_M) : this.landmarkOrbit("main"), INTRO_MS);
    }
  }

  /**
   * The model as one ArrayBuffer. Read chunk by chunk for a real progress bar
   * (fetch bodies stream on Chrome 43+); a body without a reader falls back to
   * arrayBuffer(). Aborting `signal` rejects the fetch or the pending read.
   */
  private async fetchModel(signal: AbortSignal): Promise<ArrayBuffer> {
    const response = await fetch(CAMPUS_GLB_URL, { signal, credentials: "same-origin" });
    if (!response.ok) throw new Error(`campus model: HTTP ${response.status}`);
    // Content-Length counts bytes on the wire; behind gzip/br it is not what the reader yields.
    const encoding = response.headers.get("Content-Encoding");
    const length = Number(response.headers.get("Content-Length"));
    const total = (!encoding || encoding === "identity") && Number.isFinite(length) && length > 0 ? length : null;
    const body = response.body;
    if (!body || typeof body.getReader !== "function") return response.arrayBuffer();
    const reader = body.getReader();
    // Written straight into one buffer, so the phone never holds the chunks and a copy of them at once.
    let bytes = new Uint8Array(total ?? 4 * 1024 * 1024);
    let loaded = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (loaded + value.byteLength > bytes.byteLength) {
        const grown = new Uint8Array(Math.max(bytes.byteLength * 2, loaded + value.byteLength));
        grown.set(bytes.subarray(0, loaded));
        bytes = grown;
      }
      bytes.set(value, loaded);
      loaded += value.byteLength;
      this.onProgress(loaded, total);
    }
    return loaded === bytes.byteLength ? bytes.buffer : bytes.slice(0, loaded).buffer;
  }

  private onProgress(loaded: number, total: number | null): void {
    if (this.disposed) return;
    const now = performance.now();
    if (now - this.lastProgressAt < PROGRESS_THROTTLE_MS) return;
    this.lastProgressAt = now;
    this.callbacks.onProgress(loaded, total);
  }

  private prepareModel(root: THREE.Object3D): void {
    const materials = new Map<THREE.Material, THREE.Material>();
    root.traverse((object) => {
      const mesh = object as THREE.Mesh;
      if (!mesh.isMesh) return;
      // The slimmed model ships without normals (they were the heaviest attribute); Lambert needs them.
      if (!mesh.geometry.getAttribute("normal")) mesh.geometry.computeVertexNormals();
      mesh.material = Array.isArray(mesh.material) ? mesh.material.map((material) => toLambert(material, materials)) : toLambert(mesh.material, materials);
      mesh.castShadow = false;
      mesh.receiveShadow = false;
    });
    // A static campus: compute world matrices once and never again.
    root.updateMatrixWorld(true);
    root.traverse((object) => {
      object.matrixAutoUpdate = false;
    });
  }

  // -------------------------------------------------------------------------
  // Scene furniture.

  private applyLighting(): void {
    const sun = campusSunPosition(new Date());
    const lighting = sceneLighting(sun.phase);
    (this.scene.background as THREE.Color | null)?.setHex(lighting.sky);
    this.fog.color.setHex(lighting.sky);
    this.hemisphere.color.setHex(lighting.hemisphereSky);
    this.hemisphere.groundColor.setHex(lighting.hemisphereGround);
    this.hemisphere.intensity = lighting.hemisphereIntensity;
    this.sun.color.setHex(lighting.sunColor);
    this.sun.intensity = lighting.sunIntensity;
    const direction = sunDirectionInScene(sun);
    this.sun.position.set(direction.x * 1000, direction.y * 1000, direction.z * 1000);
  }

  private buildMarker(): void {
    this.disc.rotation.x = -Math.PI / 2;
    this.ring.rotation.x = -Math.PI / 2;
    this.disc.renderOrder = 20;
    this.ring.renderOrder = 21;
    this.beam.renderOrder = 22;
    this.markerGroup.add(this.disc, this.ring, this.beam);
    const haloTexture = makeHaloTexture();
    if (haloTexture) {
      this.halo = new THREE.Sprite(new THREE.SpriteMaterial({ map: haloTexture, transparent: true, depthTest: false, depthWrite: false, sizeAttenuation: false }));
      this.halo.renderOrder = 23;
      this.markerGroup.add(this.halo);
    }
    const dotTexture = makeDotTexture("#00948c");
    if (dotTexture) {
      this.dot = new THREE.Sprite(new THREE.SpriteMaterial({ map: dotTexture, transparent: true, depthTest: false, depthWrite: false, sizeAttenuation: false }));
      this.dot.renderOrder = 24;
      this.markerGroup.add(this.dot);
    }
  }

  private buildLabels(): void {
    const group = this.labelGroup;
    // Name tags over an empty sky while the model streams in would only confuse.
    group.visible = false;
    let priority = 0;
    for (const landmark of this.map.landmarks) {
      if (HIDDEN_LANDMARKS.has(landmark.id)) continue;
      const made = makeLabel(landmark.short, this.fontFamily);
      if (!made) continue;
      const [x, y] = landmark.xy;
      const world = new THREE.Vector3(x, sampleElevation(x, y, this.map.elevation) + 28, -y);
      made.sprite.position.copy(world);
      group.add(made.sprite);
      this.labels.push({ sprite: made.sprite, aspect: made.aspect, world, priority: priority++ });
    }
    this.scene.add(group);
  }

  private rebuildTrail(): void {
    if (this.trailGroup) {
      disposeTree(this.trailGroup);
      this.scene.remove(this.trailGroup);
      this.trailGroup = null;
    }
    const points = this.input.trail;
    if (points.length < 2) return;
    const muted = this.input.marker ? markerAppearance(this.input.marker.freshness).muted : false;
    const color = muted ? ACCENT_MUTED : ACCENT;
    const group = new THREE.Group();
    const ribbon = new THREE.Mesh(
      buildRibbon(points, TRAIL_WIDTH_M, TRAIL_LIFT_M),
      new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.85, side: THREE.DoubleSide, depthWrite: false }),
    );
    ribbon.renderOrder = 10;
    // A 1 px line on top keeps the path visible when the ribbon is thinner than a pixel from far away.
    const line = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(points.map(([x, y, z]) => new THREE.Vector3(x, z + TRAIL_LIFT_M + 0.2, -y))),
      new THREE.LineBasicMaterial({ color }),
    );
    line.renderOrder = 11;
    group.add(ribbon, line);
    this.trailGroup = group;
    this.scene.add(group);
  }

  private syncMarker(): void {
    const marker = this.input.marker;
    this.markerGroup.visible = marker !== null && this.ready;
    if (!marker) return;
    const muted = markerAppearance(marker.freshness).muted;
    const color = muted ? ACCENT_MUTED : ACCENT;
    this.beam.material.color.setHex(color);
    this.disc.material.color.setHex(color);
    this.ring.material.color.setHex(color);
    this.dot?.material.color.setHex(muted ? 0xb8bec3 : 0xffffff);
    const radius = Math.max(marker.accuracyM ?? 0, 4);
    this.disc.position.set(marker.x, marker.z + 0.4, -marker.y);
    this.disc.scale.setScalar(radius);
    this.ring.position.copy(this.disc.position);
    this.ring.scale.setScalar(radius);
    this.disc.visible = marker.accuracyM !== null;
    this.ring.visible = marker.accuracyM !== null;
  }

  // -------------------------------------------------------------------------
  // Data in.

  setInput(next: Scene3DInput): void {
    if (this.disposed) return;
    const previous = this.input;
    this.input = next;
    const moved = next.marker !== null && (previous.marker === null || previous.marker.x !== next.marker.x || previous.marker.y !== next.marker.y);
    if (this.ready) {
      if (next.trail !== previous.trail || next.marker?.freshness !== previous.marker?.freshness) this.rebuildTrail();
      this.syncMarker();
      if (moved && next.marker) {
        if (!this.centredOnMarker) {
          this.centredOnMarker = true;
          this.following = true;
          this.flyTo(this.orbitAt(next.marker.x, next.marker.y, next.marker.z, FOCUS_DISTANCE_M), FLY_MS);
        } else if (this.following && !this.fly) {
          const current = this.currentOrbit();
          this.flyTo({ ...current, target: new THREE.Vector3(next.marker.x, next.marker.z, -next.marker.y) }, 700);
        }
      }
    }
    this.updateHeartbeat();
    this.requestRender();
  }

  focus(target: CampusFocusId): void {
    if (this.disposed) return;
    if (!this.ready) {
      this.pendingFocus = target;
      return;
    }
    if (target === "overview") {
      this.following = false;
      this.flyTo(this.overviewOrbit(1.05, OVERVIEW_POLAR, this.currentOrbit().azimuth), FLY_MS);
      return;
    }
    const marker = this.input.marker;
    const point = focusPoint(target, this.map.landmarks, marker);
    if (!point) return;
    this.following = target === "me";
    const ground = target === "me" && marker ? marker.z : sampleElevation(point[0], point[1], this.map.elevation);
    this.flyTo({ ...this.orbitAt(point[0], point[1], ground, FOCUS_DISTANCE_M), azimuth: this.currentOrbit().azimuth }, FLY_MS);
  }

  zoom(direction: 1 | -1): void {
    if (this.disposed || !this.controls) return;
    const from = this.fly?.to ?? this.currentOrbit();
    const radius = Math.min(MAX_DISTANCE_M, Math.max(MIN_DISTANCE_M, from.radius * (direction > 0 ? 0.55 : 1.8)));
    this.flyTo({ ...from, radius }, ZOOM_MS);
  }

  // -------------------------------------------------------------------------
  // Camera.

  private orbitAt(x: number, y: number, ground: number, radius: number): Orbit {
    return { target: new THREE.Vector3(x, ground, -y), radius, polar: FOCUS_POLAR, azimuth: 0 };
  }

  private landmarkOrbit(id: "main"): Orbit {
    const point = focusPoint(id, this.map.landmarks, null) ?? [0, 0];
    return this.orbitAt(point[0], point[1], sampleElevation(point[0], point[1], this.map.elevation), FOCUS_DISTANCE_M);
  }

  private overviewOrbit(margin: number, polar: number, azimuth = 0): Orbit {
    const outline = boundsOfPoints(this.map.outline) ?? this.map.bounds;
    const cx = (outline.minX + outline.maxX) / 2;
    const cy = (outline.minY + outline.maxY) / 2;
    const span = Math.max(outline.maxX - outline.minX, outline.maxY - outline.minY);
    const aspect = this.height > 0 ? this.width / this.height : 1;
    const radius = Math.min(MAX_DISTANCE_M, fitOrbitRadius(span, FOV_DEG, aspect) * margin);
    return { target: new THREE.Vector3(cx, 0, -cy), radius, polar, azimuth };
  }

  private currentOrbit(): Orbit {
    const target = this.controls ? this.controls.target.clone() : new THREE.Vector3();
    const offset = this.scratch.copy(this.camera.position).sub(target);
    const spherical = new THREE.Spherical().setFromVector3(offset);
    return { target, radius: spherical.radius, polar: spherical.phi, azimuth: spherical.theta };
  }

  private setOrbit(orbit: Orbit): void {
    const offset = orbitOffset(orbit.radius, orbit.polar, orbit.azimuth);
    this.camera.position.set(orbit.target.x + offset.x, orbit.target.y + offset.y, orbit.target.z + offset.z);
    if (this.controls) this.controls.target.copy(orbit.target);
    this.camera.lookAt(orbit.target);
  }

  private flyTo(to: Orbit, duration: number): void {
    if (this.reducedMotion?.matches || duration <= 0) {
      this.fly = null;
      this.setOrbit(to);
    } else {
      this.fly = { from: this.currentOrbit(), to, start: performance.now(), duration };
    }
    this.requestRender();
  }

  private stepFly(time: number): boolean {
    const fly = this.fly;
    if (!fly) return false;
    const t = Math.max(0, Math.min(1, (time - fly.start) / fly.duration));
    const e = easeInOutCubic(t);
    const target = fly.from.target.clone().lerp(fly.to.target, e);
    let radius = Math.exp(Math.log(fly.from.radius) + (Math.log(fly.to.radius) - Math.log(fly.from.radius)) * e);
    // A long jump between two close-ups rises out and comes back down, so the eye keeps its bearings.
    const travel = fly.from.target.distanceTo(fly.to.target);
    const lift = Math.min(1.5, travel / (2 * Math.max(1, Math.min(fly.from.radius, fly.to.radius))));
    radius *= 1 + lift * Math.sin(Math.PI * e) * 0.6;
    const polar = fly.from.polar + (fly.to.polar - fly.from.polar) * e;
    const azimuth = lerpAngle(fly.from.azimuth, fly.to.azimuth, e);
    this.setOrbit({ target, radius: Math.min(MAX_DISTANCE_M, radius), polar, azimuth });
    if (t >= 1) {
      this.fly = null;
      return false;
    }
    return true;
  }

  private onControlsStart = () => {
    this.fly = null;
    this.following = false;
  };

  private clampTarget(): void {
    if (!this.controls) return;
    const { bounds } = this.map;
    const target = this.controls.target;
    const x = Math.min(bounds.maxX, Math.max(bounds.minX, target.x));
    const z = Math.min(-bounds.minY, Math.max(-bounds.maxY, target.z));
    if (x !== target.x || z !== target.z) {
      const dx = x - target.x;
      const dz = z - target.z;
      target.x = x;
      target.z = z;
      this.camera.position.x += dx;
      this.camera.position.z += dz;
    }
  }

  // -------------------------------------------------------------------------
  // Frames.

  private onWindowResize = () => this.resize();

  private resize(): void {
    const renderer = this.renderer;
    if (!renderer || this.disposed) return;
    const rect = this.container.getBoundingClientRect();
    const width = Math.max(1, Math.round(rect.width));
    const height = Math.max(1, Math.round(rect.height));
    if (width === this.width && height === this.height) return;
    this.width = width;
    this.height = height;
    renderer.setPixelRatio(rendererPixelRatio(window.devicePixelRatio, window.innerWidth, this.coarsePointer));
    renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.updateSpriteSizes();
    this.requestRender();
  }

  private updateSpriteSizes(): void {
    const unit = spriteScaleForPixels(1, this.height, FOV_DEG);
    for (const label of this.labels) label.sprite.scale.set(unit * LABEL_PX * label.aspect, unit * LABEL_PX, 1);
    this.dot?.scale.set(unit * MARKER_PX, unit * MARKER_PX, 1);
    this.halo?.scale.set(unit * MARKER_PX * 2, unit * MARKER_PX * 2, 1);
  }

  private requestRender = () => {
    if (this.frame || this.disposed || !this.renderer) return;
    this.frame = window.requestAnimationFrame(this.renderFrame);
  };

  private renderFrame = (time: number) => {
    this.frame = 0;
    const renderer = this.renderer;
    if (this.disposed || !renderer || !this.controls) return;
    const flying = this.stepFly(time);
    // With damping on, update() keeps dispatching "change" (and so asking for
    // the next frame) until the motion has settled, then stops.
    this.controls.update();
    this.clampTarget();
    this.updateDynamic(time);
    renderer.render(this.scene, this.camera);
    if (flying) this.requestRender();
  };

  private updateDynamic(time: number): void {
    const distance = this.camera.position.distanceTo(this.controls?.target ?? this.scratch.set(0, 0, 0));
    this.fog.near = distance * 1.4 + 300;
    this.fog.far = distance * 4 + 2500;

    const marker = this.input.marker;
    if (marker && this.markerGroup.visible) {
      const height = Math.max(14, Math.min(140, distance * 0.07));
      const thickness = Math.max(0.8, Math.min(5, distance * 0.0025));
      this.beam.scale.set(thickness, height, thickness);
      this.beam.position.set(marker.x, marker.z + height / 2, -marker.y);
      this.dot?.position.set(marker.x, marker.z + height, -marker.y);
      if (this.halo) {
        this.halo.position.set(marker.x, marker.z + height, -marker.y);
        const appearance = markerAppearance(marker.freshness);
        const breathing = appearance.pulse && this.heartbeat !== 0;
        const phase = breathing ? pulsePhase(time) : 0.4;
        const unit = spriteScaleForPixels(1, this.height, FOV_DEG) * MARKER_PX;
        this.halo.visible = appearance.pulse;
        this.halo.scale.set(unit * (1.1 + 1.6 * phase), unit * (1.1 + 1.6 * phase), 1);
        this.halo.material.opacity = 0.75 * (1 - phase);
      }
    }

    this.layoutLabels();
  }

  /** Hides a label that would land on top of a higher-priority one, recomputed per frame for nine labels. */
  private layoutLabels(): void {
    if (this.labels.length === 0 || this.height === 0) return;
    const kept: Array<{ x: number; y: number; w: number; h: number }> = [];
    const projected = this.scratch;
    for (const label of this.labels) {
      projected.copy(label.world).project(this.camera);
      const onScreen = projected.z < 1 && Math.abs(projected.x) <= 1.1 && Math.abs(projected.y) <= 1.1;
      if (!onScreen) {
        label.sprite.visible = false;
        continue;
      }
      const sx = ((projected.x + 1) / 2) * this.width;
      const sy = ((1 - projected.y) / 2) * this.height;
      const h = LABEL_PX;
      const w = LABEL_PX * label.aspect;
      const box = { x: sx - w / 2, y: sy - h, w, h };
      const clear = kept.every((other) => box.x >= other.x + other.w || other.x >= box.x + box.w || box.y >= other.y + other.h || other.y >= box.y + box.h);
      label.sprite.visible = clear;
      if (clear) kept.push(box);
    }
  }

  // -------------------------------------------------------------------------
  // Breathing.

  private onVisibility = () => {
    this.updateHeartbeat();
    if (document.visibilityState !== "hidden") this.requestRender();
  };

  private updateHeartbeat(): void {
    const marker = this.input.marker;
    const want =
      !this.disposed &&
      this.ready &&
      marker !== null &&
      markerAppearance(marker.freshness).pulse &&
      !this.reducedMotion?.matches &&
      document.visibilityState !== "hidden";
    if (want && !this.heartbeat) {
      this.heartbeat = window.setInterval(this.onHeartbeat, PULSE_3D_FRAME_MS);
    } else if (!want && this.heartbeat) {
      window.clearInterval(this.heartbeat);
      this.heartbeat = 0;
      this.requestRender();
    }
  }

  /** A tick only moves the halo; with the halo out of view it would redraw an identical frame. */
  private onHeartbeat = () => {
    if (this.haloInView()) this.requestRender();
  };

  private haloInView(): boolean {
    const halo = this.halo;
    if (!halo || !halo.visible || !this.markerGroup.visible || this.height === 0) return false;
    const camera = this.camera;
    // Any camera move schedules its own frame; this only has to be right for the camera as it stands.
    camera.updateMatrixWorld();
    this.frustumMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.frustumMatrix);
    // A fixed-pixel sprite: its widest breath is MARKER_PX * 2.7 across, so a
    // MARKER_PX * 1.5 radius keeps a halo whose centre is just off screen.
    const radius = spriteScaleForPixels(MARKER_PX * 1.5, this.height, FOV_DEG) * camera.position.distanceTo(halo.position);
    this.haloBounds.set(halo.position, radius);
    return this.frustum.intersectsSphere(this.haloBounds);
  }
}
