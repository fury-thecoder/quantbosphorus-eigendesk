import React, { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { ZeroCopyEssviSurfaceViews } from '@quantbosphorus/quant-core';
import { ColorPalette, VolShaderOverlayMode } from '../types';

export interface SurfaceMarker3D {
  rowIdx: number;
  colIdx: number;
  label: string;
  color: string;
}

export interface ThreeSurfaceViewportProps {
  width: number;
  height: number;
  zMatrix: number[][];
  overlayZMatrix?: number[][];
  xLabels: string[];
  yLabels: string[];
  zUnit: string;
  palette: ColorPalette;
  showWireframe: boolean;
  showOverlay: boolean;
  autoRotate: boolean;
  cameraPreset: 'ISO' | 'FRONT' | 'SIDE' | 'TOP';
  markers?: SurfaceMarker3D[];
  highlightNegative?: boolean;
  paused?: boolean;
  onSelectRow?: (rowIdx: number) => void;
  /** Vol-surface shader overlay (undefined for non-IV surfaces => default palette behaviour). */
  shaderMode?: VolShaderOverlayMode;
  onChangeShaderMode?: (mode: VolShaderOverlayMode) => void;
  localVolZMatrix?: number[][];
  durrlemanGMatrix?: number[][];
  partialWTMatrix?: number[][];
  arbitrageHeatmapMatrix?: number[][];
  zeroCopyViews?: ZeroCopyEssviSurfaceViews;
}

export interface SurfaceVertexRgbParams {
  normHeight: number;
  palette: ColorPalette;
  highlightNegative: boolean;
  rawValue: number;
  shaderMode: VolShaderOverlayMode;
  durrlemanG?: number;
  partialWT?: number;
  violationScore?: number;
  out: Float32Array;
  offset: number;
}

const MAX_ROWS = 32;
const MAX_COLS = 32;
const MAX_VERTS = MAX_ROWS * MAX_COLS;
const MAX_INDICES = (MAX_ROWS - 1) * (MAX_COLS - 1) * 6;
const MAX_MARKERS = 32;

function samplePaletteInto(t: number, palette: ColorPalette, out: Float32Array, offset: number): void {
  const c = Math.max(0, Math.min(1, t));
  if (palette === 'EMERALD_CRIMSON') {
    if (c < 0.5) {
      const u = c * 2;
      out[offset] = 0.85 - 0.72 * u;
      out[offset + 1] = 0.18 + 0.15 * u;
      out[offset + 2] = 0.25 + 0.1 * u;
      return;
    }
    const u = (c - 0.5) * 2;
    out[offset] = 0.06 + 0.04 * u;
    out[offset + 1] = 0.35 + 0.55 * u;
    out[offset + 2] = 0.35 + 0.25 * u;
    return;
  }
  if (palette === 'INFERNO') {
    out[offset] = Math.min(1, 0.12 + 1.35 * c);
    out[offset + 1] = Math.pow(c, 1.45) * 0.88;
    out[offset + 2] = Math.max(0.08, 0.55 * Math.sin(c * Math.PI));
    return;
  }
  if (palette === 'VIRIDIS') {
    out[offset] = 0.26 + 0.72 * Math.pow(c, 1.8);
    out[offset + 1] = 0.08 + 0.82 * c;
    out[offset + 2] = 0.34 + 0.35 * Math.sin(c * Math.PI * 0.85);
    return;
  }
  // EIGEN_CYAN
  if (c < 0.55) {
    const u = c / 0.55;
    out[offset] = 0.06 + 0.1 * u;
    out[offset + 1] = 0.16 + 0.62 * u;
    out[offset + 2] = 0.38 + 0.57 * u;
    return;
  }
  const u = (c - 0.55) / 0.45;
  out[offset] = 0.16 + 0.82 * u;
  out[offset + 1] = 0.78 - 0.12 * u;
  out[offset + 2] = 0.95 - 0.78 * u;
}

/**
 * Writes one vertex RGB triple in place (zero allocation) for the active shader overlay:
 *  - IMPLIED_VOL: palette ramp (negative values highlighted when requested)
 *  - DUPIRE_LOCAL_VOL: cyan -> emerald -> amber thermal ramp
 *  - ARBITRAGE_HEATMAP: crimson where g(k) < 0 or dw/dT < 0 (or violation score > 0), calm emerald-slate elsewhere
 */
export function computeSurfaceVertexRgb(p: SurfaceVertexRgbParams): void {
  const { normHeight, out, offset } = p;
  const c = Math.max(0, Math.min(1, normHeight));
  if (p.shaderMode === 'DUPIRE_LOCAL_VOL') {
    out[offset] = Math.min(1, 0.05 + 0.9 * Math.pow(c, 1.3));
    out[offset + 1] = Math.min(1, 0.28 + 0.64 * Math.sin(c * Math.PI * 0.85));
    out[offset + 2] = Math.max(0, 0.88 - 0.65 * c);
    return;
  }
  if (p.shaderMode === 'ARBITRAGE_HEATMAP') {
    const violated =
      (p.durrlemanG !== undefined && p.durrlemanG < 0) ||
      (p.partialWT !== undefined && p.partialWT < 0) ||
      (p.violationScore !== undefined && p.violationScore > 0);
    if (violated) {
      const sev = Math.min(1, Math.max(0, (p.violationScore ?? 0) * 2));
      out[offset] = 0.88 + 0.12 * sev;
      out[offset + 1] = 0.08 * (1 - sev);
      out[offset + 2] = 0.14 * (1 - sev);
    } else {
      out[offset] = 0.06;
      out[offset + 1] = 0.36 + 0.28 * c;
      out[offset + 2] = 0.42 + 0.2 * c;
    }
    return;
  }
  if (p.highlightNegative && p.rawValue < 0) {
    out[offset] = 0.94;
    out[offset + 1] = 0.27;
    out[offset + 2] = 0.27;
    return;
  }
  samplePaletteInto(c, p.palette, out, offset);
}

interface PreallocatedSurfacePipeline {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  mainGeo: THREE.BufferGeometry;
  mainPos: Float32Array;
  mainCol: Float32Array;
  mainIdx: Uint16Array;
  mainMesh: THREE.Mesh;
  wireMesh: THREE.Mesh;
  overGeo: THREE.BufferGeometry;
  overPos: Float32Array;
  overIdx: Uint16Array;
  overMesh: THREE.Mesh;
  markerInstanced: THREE.InstancedMesh;
  scratchMatrix: THREE.Matrix4;
  scratchColor: THREE.Color;
  lastRows: number;
  lastCols: number;
}

/**
 * Zero-Allocation Three.js WebGL 3D Surface Renderer.
 * Pre-allocates static BufferGeometries & InstancedMesh once on mount and mutates
 * Float32Array vertex positions & RGB colors directly in place on every tick via
 * geometry.attributes.position.needsUpdate = true.
 */
export const ThreeSurfaceViewport: React.FC<ThreeSurfaceViewportProps> = ({
  width,
  height,
  zMatrix,
  overlayZMatrix,
  xLabels,
  yLabels,
  zUnit,
  palette,
  showWireframe,
  showOverlay,
  autoRotate,
  cameraPreset,
  markers = [],
  highlightNegative = false,
  paused = false,
  onSelectRow,
  shaderMode,
  onChangeShaderMode,
  localVolZMatrix,
  durrlemanGMatrix,
  partialWTMatrix,
  arbitrageHeatmapMatrix,
  zeroCopyViews,
}) => {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const [webglFailed, setWebglFailed] = useState(false);
  const [hoverText, setHoverText] = useState<string>('');

  const autoRotateRef = useRef(autoRotate);
  autoRotateRef.current = autoRotate;
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const rafIdRef = useRef<number>(0);
  const animateRef = useRef<(() => void) | null>(null);

  const orbitRef = useRef({ theta: 0.72, phi: 0.98, radius: 9.2, dragging: false, lastX: 0, lastY: 0 });
  const gpuRef = useRef<PreallocatedSurfacePipeline | null>(null);

  useEffect(() => {
    if (cameraPreset === 'ISO') {
      orbitRef.current.theta = 0.72;
      orbitRef.current.phi = 0.98;
      orbitRef.current.radius = 9.2;
    } else if (cameraPreset === 'FRONT') {
      orbitRef.current.theta = 0.02;
      orbitRef.current.phi = 1.25;
      orbitRef.current.radius = 8.6;
    } else if (cameraPreset === 'SIDE') {
      orbitRef.current.theta = Math.PI / 2;
      orbitRef.current.phi = 1.22;
      orbitRef.current.radius = 8.8;
    } else if (cameraPreset === 'TOP') {
      orbitRef.current.theta = 0.01;
      orbitRef.current.phi = 0.18;
      orbitRef.current.radius = 9.6;
    }
  }, [cameraPreset]);

  // Pre-allocate static GPU buffers & meshes ONCE on mount (zero per-tick allocations)
  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
    } catch {
      setWebglFailed(true);
      return;
    }

    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(Math.max(120, width), Math.max(120, height));
    container.innerHTML = '';
    container.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(42, Math.max(1, width) / Math.max(1, height), 0.1, 100);

    const ambient = new THREE.AmbientLight(0xdbeafe, 0.88);
    const dirLight = new THREE.DirectionalLight(0xffffff, 0.92);
    dirLight.position.set(6, 12, 8);
    scene.add(ambient, dirLight);

    const grid = new THREE.GridHelper(6.6, 12, 0x38bdf8, 0x1e293b);
    grid.position.y = -1.6;
    scene.add(grid);

    // Pre-allocated primary surface BufferGeometry with DynamicDrawUsage
    const mainPos = new Float32Array(MAX_VERTS * 3);
    const mainCol = new Float32Array(MAX_VERTS * 3);
    const mainNorm = new Float32Array(MAX_VERTS * 3);
    const mainIdx = new Uint16Array(MAX_INDICES);

    const mainGeo = new THREE.BufferGeometry();
    const posAttr = new THREE.BufferAttribute(mainPos, 3);
    posAttr.setUsage(THREE.DynamicDrawUsage);
    const colAttr = new THREE.BufferAttribute(mainCol, 3);
    colAttr.setUsage(THREE.DynamicDrawUsage);
    const normAttr = new THREE.BufferAttribute(mainNorm, 3);
    normAttr.setUsage(THREE.DynamicDrawUsage);
    const idxAttr = new THREE.BufferAttribute(mainIdx, 1);
    idxAttr.setUsage(THREE.DynamicDrawUsage);

    mainGeo.setAttribute('position', posAttr);
    mainGeo.setAttribute('color', colAttr);
    mainGeo.setAttribute('normal', normAttr);
    mainGeo.setIndex(idxAttr);
    mainGeo.setDrawRange(0, 0);

    const mainMat = new THREE.MeshPhongMaterial({
      vertexColors: true,
      side: THREE.DoubleSide,
      shininess: 35,
      transparent: true,
      opacity: 0.92,
    });
    const mainMesh = new THREE.Mesh(mainGeo, mainMat);
    mainMesh.frustumCulled = false;

    // Wireframe shares the exact same GPU BufferGeometry (zero extra vertex buffer!)
    const wireMat = new THREE.MeshBasicMaterial({
      color: 0xe2e8f0,
      wireframe: true,
      transparent: true,
      opacity: 0.22,
    });
    const wireMesh = new THREE.Mesh(mainGeo, wireMat);
    wireMesh.frustumCulled = false;

    // Pre-allocated SVI Arbitrage-Free Overlay BufferGeometry
    const overPos = new Float32Array(MAX_VERTS * 3);
    const overIdx = new Uint16Array(MAX_INDICES);
    const overGeo = new THREE.BufferGeometry();
    const overPosAttr = new THREE.BufferAttribute(overPos, 3);
    overPosAttr.setUsage(THREE.DynamicDrawUsage);
    const overIdxAttr = new THREE.BufferAttribute(overIdx, 1);
    overIdxAttr.setUsage(THREE.DynamicDrawUsage);
    overGeo.setAttribute('position', overPosAttr);
    overGeo.setIndex(overIdxAttr);
    overGeo.setDrawRange(0, 0);

    const overMat = new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      wireframe: true,
      transparent: true,
      opacity: 0.72,
    });
    const overMesh = new THREE.Mesh(overGeo, overMat);
    overMesh.position.y = 0.03;
    overMesh.frustumCulled = false;

    // Pre-allocated InstancedMesh for Arbitrage / Inversion Marker Spheres (zero per-tick sphere allocs)
    const sphereGeo = new THREE.SphereGeometry(0.14, 14, 14);
    const sphereMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
    const markerInstanced = new THREE.InstancedMesh(sphereGeo, sphereMat, MAX_MARKERS);
    markerInstanced.count = 0;
    markerInstanced.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    markerInstanced.frustumCulled = false;

    scene.add(mainMesh, wireMesh, overMesh, markerInstanced);

    gpuRef.current = {
      renderer,
      scene,
      camera,
      mainGeo,
      mainPos,
      mainCol,
      mainIdx,
      mainMesh,
      wireMesh,
      overGeo,
      overPos,
      overIdx,
      overMesh,
      markerInstanced,
      scratchMatrix: new THREE.Matrix4(),
      scratchColor: new THREE.Color(),
      lastRows: 0,
      lastCols: 0,
    };

    const animate = () => {
      if (pausedRef.current) {
        rafIdRef.current = 0;
        return;
      }
      rafIdRef.current = requestAnimationFrame(animate);
      if (autoRotateRef.current && !orbitRef.current.dragging) {
        orbitRef.current.theta += 0.0045;
      }
      const { theta, phi, radius } = orbitRef.current;
      camera.position.set(
        radius * Math.sin(phi) * Math.sin(theta),
        radius * Math.cos(phi),
        radius * Math.sin(phi) * Math.cos(theta)
      );
      camera.lookAt(0, 0, 0);
      renderer.render(scene, camera);
    };
    animateRef.current = animate;
    if (!pausedRef.current) {
      animate();
    }

    return () => {
      if (rafIdRef.current) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = 0;
      }
      animateRef.current = null;
      mainGeo.dispose();
      overGeo.dispose();
      sphereGeo.dispose();
      mainMat.dispose();
      wireMat.dispose();
      overMat.dispose();
      sphereMat.dispose();
      grid.geometry.dispose();
      if (Array.isArray(grid.material)) grid.material.forEach((m) => m.dispose());
      else grid.material.dispose();
      renderer.dispose();
      if (container.contains(renderer.domElement)) {
        container.removeChild(renderer.domElement);
      }
      gpuRef.current = null;
    };
  }, []);

  // Resize WebGL viewport smoothly
  useEffect(() => {
    const gpu = gpuRef.current;
    if (!gpu) return;
    const w = Math.max(120, width);
    const h = Math.max(120, height);
    gpu.renderer.setSize(w, h);
    gpu.camera.aspect = w / h;
    gpu.camera.updateProjectionMatrix();
  }, [width, height]);

  // Pause / Resume WebGL rAF loop instantaneously on Execution Mode toggle without unmounting GPU context
  useEffect(() => {
    pausedRef.current = Boolean(paused);
    if (paused) {
      if (rafIdRef.current) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = 0;
      }
    } else if (animateRef.current && !rafIdRef.current) {
      animateRef.current();
    }
  }, [paused]);

  // Zero-Allocation In-Place Float32Array Mutation pushed straight to GPU memory
  useEffect(() => {
    const gpu = gpuRef.current;
    if (paused || !gpu || zMatrix.length < 2 || zMatrix[0].length < 2) return;

    const rows = Math.min(MAX_ROWS, zMatrix.length);
    const cols = Math.min(MAX_COLS, zMatrix[0].length);

    let zMin = Infinity;
    let zMax = -Infinity;
    const zc = zeroCopyViews && zeroCopyViews.rows === rows && zeroCopyViews.cols === cols ? zeroCopyViews : undefined;
    const useLocalVol =
      shaderMode === 'DUPIRE_LOCAL_VOL' && Boolean(zc || (localVolZMatrix && localVolZMatrix.length >= rows));
    const heightAt = (r: number, c: number): number => {
      if (useLocalVol) {
        if (zc) return zc.dupireLocalVolView[r * cols + c] * 100;
        return (localVolZMatrix?.[r]?.[c] ?? 0) * 100;
      }
      return zMatrix[r]?.[c] ?? 0;
    };
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const v = heightAt(r, c);
        if (v < zMin) zMin = v;
        if (v > zMax) zMax = v;
      }
    }
    const zSpan = Math.max(1e-6, zMax - zMin);
    const spanX = 5.8;
    const spanZ = 5.2;
    const heightScale = 2.9;

    // 1. Mutate main surface Float32Array positions & RGB colors directly in place
    let vPtr = 0;
    for (let r = 0; r < rows; r++) {
      const nz = (rows > 1 ? r / (rows - 1) - 0.5 : 0) * spanZ;
      for (let c = 0; c < cols; c++) {
        const nx = (cols > 1 ? c / (cols - 1) - 0.5 : 0) * spanX;
        const val = heightAt(r, c);
        const norm = (val - zMin) / zSpan;
        const ny = norm * heightScale - 1.35;

        gpu.mainPos[vPtr] = nx;
        gpu.mainPos[vPtr + 1] = ny;
        gpu.mainPos[vPtr + 2] = nz;

        const cellIdx = r * cols + c;
        computeSurfaceVertexRgb({
          normHeight: norm,
          palette,
          highlightNegative,
          rawValue: val,
          shaderMode: shaderMode ?? 'IMPLIED_VOL',
          durrlemanG: zc ? zc.durrlemanGView[cellIdx] : durrlemanGMatrix?.[r]?.[c],
          partialWT: zc ? zc.partialWTView[cellIdx] : partialWTMatrix?.[r]?.[c],
          violationScore: zc ? zc.arbitrageHeatmapView[cellIdx] : arbitrageHeatmapMatrix?.[r]?.[c],
          out: gpu.mainCol,
          offset: vPtr,
        });

        if (overlayZMatrix && overlayZMatrix[r]) {
          const ov = overlayZMatrix[r][c] ?? val;
          gpu.overPos[vPtr] = nx;
          gpu.overPos[vPtr + 1] = ((ov - zMin) / zSpan) * heightScale - 1.35;
          gpu.overPos[vPtr + 2] = nz;
        }

        vPtr += 3;
      }
    }

    // 2. Only rewrite triangle index buffer when grid dimensions (rows × cols) change
    const activeIndexCount = (rows - 1) * (cols - 1) * 6;
    if (rows !== gpu.lastRows || cols !== gpu.lastCols) {
      let iPtr = 0;
      for (let r = 0; r < rows - 1; r++) {
        for (let c = 0; c < cols - 1; c++) {
          const a = r * cols + c;
          const b = a + 1;
          const d = (r + 1) * cols + c;
          const e = d + 1;
          gpu.mainIdx[iPtr] = a;
          gpu.mainIdx[iPtr + 1] = d;
          gpu.mainIdx[iPtr + 2] = b;
          gpu.mainIdx[iPtr + 3] = b;
          gpu.mainIdx[iPtr + 4] = d;
          gpu.mainIdx[iPtr + 5] = e;

          gpu.overIdx[iPtr] = a;
          gpu.overIdx[iPtr + 1] = d;
          gpu.overIdx[iPtr + 2] = b;
          gpu.overIdx[iPtr + 3] = b;
          gpu.overIdx[iPtr + 4] = d;
          gpu.overIdx[iPtr + 5] = e;
          iPtr += 6;
        }
      }
      if (gpu.mainGeo.index) gpu.mainGeo.index.needsUpdate = true;
      if (gpu.overGeo.index) gpu.overGeo.index.needsUpdate = true;
      gpu.mainGeo.setDrawRange(0, activeIndexCount);
      gpu.overGeo.setDrawRange(0, activeIndexCount);
      gpu.lastRows = rows;
      gpu.lastCols = cols;
    }

    // Flag GPU buffer uploads in place
    gpu.mainGeo.attributes.position.needsUpdate = true;
    gpu.mainGeo.attributes.color.needsUpdate = true;
    gpu.mainGeo.computeVertexNormals();
    if (gpu.mainGeo.attributes.normal) {
      gpu.mainGeo.attributes.normal.needsUpdate = true;
    }
    gpu.mainGeo.computeBoundingSphere();

    gpu.wireMesh.visible = showWireframe;
    gpu.overMesh.visible = Boolean(showOverlay && !useLocalVol && overlayZMatrix && overlayZMatrix.length === rows);
    if (gpu.overMesh.visible) {
      gpu.overGeo.attributes.position.needsUpdate = true;
    }

    // 3. Mutate pre-allocated InstancedMesh transforms & colors in place for Arbitrage markers
    const activeMarkers = Math.min(MAX_MARKERS, markers.length);
    gpu.markerInstanced.count = activeMarkers;
    for (let m = 0; m < activeMarkers; m++) {
      const mk = markers[m];
      const val = mk.rowIdx < rows && mk.colIdx < cols ? heightAt(mk.rowIdx, mk.colIdx) : undefined;
      if (val === undefined) continue;
      const nx = (cols > 1 ? mk.colIdx / (cols - 1) - 0.5 : 0) * spanX;
      const nz = (rows > 1 ? mk.rowIdx / (rows - 1) - 0.5 : 0) * spanZ;
      const ny = ((val - zMin) / zSpan) * heightScale - 1.35 + 0.14;
      gpu.scratchMatrix.makeTranslation(nx, ny, nz);
      gpu.markerInstanced.setMatrixAt(m, gpu.scratchMatrix);
      gpu.scratchColor.set(mk.color);
      gpu.markerInstanced.setColorAt(m, gpu.scratchColor);
    }
    gpu.markerInstanced.instanceMatrix.needsUpdate = true;
    if (gpu.markerInstanced.instanceColor) {
      gpu.markerInstanced.instanceColor.needsUpdate = true;
    }
  }, [
    zMatrix,
    overlayZMatrix,
    palette,
    showWireframe,
    showOverlay,
    markers,
    highlightNegative,
    paused,
    shaderMode,
    localVolZMatrix,
    durrlemanGMatrix,
    partialWTMatrix,
    arbitrageHeatmapMatrix,
    zeroCopyViews,
  ]);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    orbitRef.current.dragging = true;
    orbitRef.current.lastX = e.clientX;
    orbitRef.current.lastY = e.clientY;
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (orbitRef.current.dragging) {
      const dx = e.clientX - orbitRef.current.lastX;
      const dy = e.clientY - orbitRef.current.lastY;
      orbitRef.current.lastX = e.clientX;
      orbitRef.current.lastY = e.clientY;
      orbitRef.current.theta -= dx * 0.008;
      orbitRef.current.phi = Math.max(0.14, Math.min(Math.PI / 2 - 0.04, orbitRef.current.phi - dy * 0.008));
      return;
    }

    const gpu = gpuRef.current;
    const el = mountRef.current;
    if (!gpu || !el || zMatrix.length < 2) return;
    const rect = el.getBoundingClientRect();
    const mouse = new THREE.Vector2(
      ((e.clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1,
      -((e.clientY - rect.top) / Math.max(1, rect.height)) * 2 + 1
    );
    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera(mouse, gpu.camera);
    const hits = raycaster.intersectObject(gpu.mainMesh, false);
    if (hits.length > 0) {
      const pt = hits[0].point;
      const colFrac = Math.max(0, Math.min(1, pt.x / 5.8 + 0.5));
      const rowFrac = Math.max(0, Math.min(1, pt.z / 5.2 + 0.5));
      const colIdx = Math.round(colFrac * (zMatrix[0].length - 1));
      const rowIdx = Math.round(rowFrac * (zMatrix.length - 1));
      const val = zMatrix[rowIdx]?.[colIdx];
      if (val !== undefined) {
        const lv = localVolZMatrix?.[rowIdx]?.[colIdx];
        const gv = durrlemanGMatrix?.[rowIdx]?.[colIdx];
        const dw = partialWTMatrix?.[rowIdx]?.[colIdx];
        const extra =
          (lv !== undefined ? ` | σ_loc=${(lv * 100).toFixed(1)}%` : '') +
          (gv !== undefined ? ` | g=${gv.toFixed(3)}` : '') +
          (dw !== undefined ? ` | ∂w/∂T=${dw.toFixed(3)}` : '');
        setHoverText(
          `${yLabels[rowIdx] || `R${rowIdx}`} × ${xLabels[colIdx] || `C${colIdx}`} = ${val.toFixed(2)}${zUnit}${extra}`
        );
        if (onSelectRow) onSelectRow(rowIdx);
      }
    }
  };

  const handlePointerUp = () => {
    orbitRef.current.dragging = false;
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    orbitRef.current.radius = Math.max(4.5, Math.min(16, orbitRef.current.radius + e.deltaY * 0.006));
  };

  if (webglFailed) {
    return (
      <div
        style={{
          width,
          height,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: '#09101d',
          color: '#94a3b8',
          fontSize: 12,
          fontFamily: 'monospace',
        }}
      >
        WebGL 3D Surface Preview ({zMatrix.length}×{zMatrix[0]?.length || 0} grid ready)
      </div>
    );
  }

  return (
    <div
      style={{
        position: 'relative',
        width,
        height,
        overflow: 'hidden',
        cursor: 'grab',
        userSelect: 'none',
        display: paused ? 'none' : 'block',
      }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerLeave={handlePointerUp}
      onWheel={handleWheel}
    >
      <div ref={mountRef} style={{ width: '100%', height: '100%' }} />
      {onChangeShaderMode && (
        <div
          onPointerDown={(e) => e.stopPropagation()}
          style={{ position: 'absolute', top: 8, right: 8, display: 'flex', gap: 4 }}
        >
          {(
            [
              ['IMPLIED_VOL', 'Implied Vol'],
              ['DUPIRE_LOCAL_VOL', 'Dupire Local Vol'],
              ['ARBITRAGE_HEATMAP', 'Arb Heatmap'],
            ] as Array<[VolShaderOverlayMode, string]>
          ).map(([mode, label]) => (
            <button
              key={mode}
              type="button"
              onClick={() => onChangeShaderMode(mode)}
              style={{
                background:
                  shaderMode === mode
                    ? mode === 'ARBITRAGE_HEATMAP'
                      ? 'rgba(220, 20, 60, 0.35)'
                      : 'rgba(56, 189, 248, 0.25)'
                    : 'rgba(9, 14, 24, 0.82)',
                border: `1px solid ${shaderMode === mode ? (mode === 'ARBITRAGE_HEATMAP' ? '#dc143c' : '#38bdf8') : '#334155'}`,
                color: shaderMode === mode ? '#f8fafc' : '#94a3b8',
                borderRadius: 4,
                padding: '2px 7px',
                fontSize: 10,
                cursor: 'pointer',
                fontFamily: 'ui-monospace, monospace',
              }}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      {hoverText && (
        <div
          style={{
            position: 'absolute',
            top: 8,
            left: 10,
            background: 'rgba(9, 14, 24, 0.86)',
            border: '1px solid rgba(56, 189, 248, 0.45)',
            borderRadius: 4,
            padding: '3px 8px',
            color: '#e0f2fe',
            fontSize: 11,
            fontFamily: 'ui-monospace, monospace',
            pointerEvents: 'none',
          }}
        >
          {hoverText}
        </div>
      )}
      <div
        style={{
          position: 'absolute',
          bottom: 6,
          right: 8,
          color: 'rgba(148, 163, 184, 0.78)',
          fontSize: 10,
          fontFamily: 'monospace',
          pointerEvents: 'none',
        }}
      >
        GPU Zero-Alloc BufferGeometry • Drag to Orbit • Scroll to Zoom
      </div>
    </div>
  );
};
