import React, { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { MicrostructureAiResult, OrderBookSnapshot } from '@quantbosphorus/quant-core';

export interface WebglDepthLadderProps {
  width: number;
  height: number;
  orderBook: OrderBookSnapshot;
  ai: MicrostructureAiResult;
  maxLevels: number;
  showMicroPrice: boolean;
  paused?: boolean;
  onHoverInfo: (info: string) => void;
}

const MAX_SIDE_LEVELS = 32;
// Each side cumulative wall uses up to (MAX_SIDE_LEVELS - 1) quads = 2 triangles = 6 verts
const MAX_WALL_VERTS = MAX_SIDE_LEVELS * 6;
// Both sides resting depth ladder bars = 2 * MAX_SIDE_LEVELS quads * 6 verts
const MAX_BAR_VERTS = MAX_SIDE_LEVELS * 2 * 6;

interface PreallocatedLadderGpu {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.OrthographicCamera;
  bidWallGeo: THREE.BufferGeometry;
  bidWallPos: Float32Array;
  bidWallCol: Float32Array;
  askWallGeo: THREE.BufferGeometry;
  askWallPos: Float32Array;
  askWallCol: Float32Array;
  barsGeo: THREE.BufferGeometry;
  barsPos: Float32Array;
  barsCol: Float32Array;
  midLineGeo: THREE.BufferGeometry;
  midLinePos: Float32Array;
  microLineGeo: THREE.BufferGeometry;
  microLinePos: Float32Array;
  microLine: THREE.Line;
}

/**
 * Hardware-Accelerated Zero-Allocation WebGL Order Book Depth Ladder.
 * Pre-allocates static BufferGeometries with Float32Array vertex positions & colors
 * and mutates them directly in place via geometry.attributes.position.needsUpdate = true
 * on every incoming SBE tick (falls back cleanly to 2D Canvas when WebGL is unavailable).
 */
export const WebglDepthLadder: React.FC<WebglDepthLadderProps> = ({
  width,
  height,
  orderBook,
  ai,
  maxLevels,
  showMicroPrice,
  paused = false,
  onHoverInfo,
}) => {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const canvasFallbackRef = useRef<HTMLCanvasElement | null>(null);
  const gpuRef = useRef<PreallocatedLadderGpu | null>(null);
  const [useCanvasFallback, setUseCanvasFallback] = useState(false);

  // Initialize pre-allocated Three.js Orthographic GPU pipeline ONCE on mount
  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: 'high-performance' });
    } catch {
      setUseCanvasFallback(true);
      return;
    }

    renderer.setClearColor(0x060b14, 1);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(Math.max(120, width), Math.max(100, height));
    container.innerHTML = '';
    container.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    const camera = new THREE.OrthographicCamera(0, 1, 1, 0, -5, 5);
    camera.position.z = 2;

    const makeDynamicGeo = (maxVerts: number) => {
      const pos = new Float32Array(maxVerts * 3);
      const col = new Float32Array(maxVerts * 3);
      const geo = new THREE.BufferGeometry();
      const posAttr = new THREE.BufferAttribute(pos, 3);
      posAttr.setUsage(THREE.DynamicDrawUsage);
      const colAttr = new THREE.BufferAttribute(col, 3);
      colAttr.setUsage(THREE.DynamicDrawUsage);
      geo.setAttribute('position', posAttr);
      geo.setAttribute('color', colAttr);
      geo.setDrawRange(0, 0);
      return { geo, pos, col };
    };

    const bidWall = makeDynamicGeo(MAX_WALL_VERTS);
    const askWall = makeDynamicGeo(MAX_WALL_VERTS);
    const bars = makeDynamicGeo(MAX_BAR_VERTS);

    const wallMat = new THREE.MeshBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.42,
      side: THREE.DoubleSide,
    });
    const barMat = new THREE.MeshBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.85,
      side: THREE.DoubleSide,
    });

    const bidMesh = new THREE.Mesh(bidWall.geo, wallMat);
    const askMesh = new THREE.Mesh(askWall.geo, wallMat);
    const barsMesh = new THREE.Mesh(bars.geo, barMat);
    bidMesh.frustumCulled = false;
    askMesh.frustumCulled = false;
    barsMesh.frustumCulled = false;

    const midLinePos = new Float32Array(6);
    const midLineGeo = new THREE.BufferGeometry();
    const midAttr = new THREE.BufferAttribute(midLinePos, 3);
    midAttr.setUsage(THREE.DynamicDrawUsage);
    midLineGeo.setAttribute('position', midAttr);
    const midMat = new THREE.LineBasicMaterial({ color: 0x94a3b8 });
    const midLine = new THREE.Line(midLineGeo, midMat);

    const microLinePos = new Float32Array(6);
    const microLineGeo = new THREE.BufferGeometry();
    const microAttr = new THREE.BufferAttribute(microLinePos, 3);
    microAttr.setUsage(THREE.DynamicDrawUsage);
    microLineGeo.setAttribute('position', microAttr);
    const microMat = new THREE.LineBasicMaterial({ color: 0x38bdf8 });
    const microLine = new THREE.Line(microLineGeo, microMat);

    scene.add(bidMesh, askMesh, barsMesh, midLine, microLine);

    gpuRef.current = {
      renderer,
      scene,
      camera,
      bidWallGeo: bidWall.geo,
      bidWallPos: bidWall.pos,
      bidWallCol: bidWall.col,
      askWallGeo: askWall.geo,
      askWallPos: askWall.pos,
      askWallCol: askWall.col,
      barsGeo: bars.geo,
      barsPos: bars.pos,
      barsCol: bars.col,
      midLineGeo,
      midLinePos,
      microLineGeo,
      microLinePos,
      microLine,
    };

    return () => {
      bidWall.geo.dispose();
      askWall.geo.dispose();
      bars.geo.dispose();
      midLineGeo.dispose();
      microLineGeo.dispose();
      wallMat.dispose();
      barMat.dispose();
      midMat.dispose();
      microMat.dispose();
      renderer.dispose();
      if (container.contains(renderer.domElement)) {
        container.removeChild(renderer.domElement);
      }
      gpuRef.current = null;
    };
  }, []);

  useEffect(() => {
    const gpu = gpuRef.current;
    if (!gpu) return;
    gpu.renderer.setSize(Math.max(120, width), Math.max(100, height));
    gpu.renderer.render(gpu.scene, gpu.camera);
  }, [width, height]);

  // Zero-Allocation In-Place GPU Vertex & Color Buffer Mutation on Every Order Book Tick
  useEffect(() => {
    if (paused) return;
    const bids = orderBook.bids.slice(0, Math.min(MAX_SIDE_LEVELS, maxLevels));
    const asks = orderBook.asks.slice(0, Math.min(MAX_SIDE_LEVELS, maxLevels));
    if (bids.length === 0 || asks.length === 0) return;

    const minP = bids[bids.length - 1].price;
    const maxP = asks[asks.length - 1].price;
    const priceSpan = Math.max(1e-6, maxP - minP);
    const maxCum = Math.max(1e-6, bids[bids.length - 1].cumulative, asks[asks.length - 1].cumulative);
    const maxSingle = Math.max(1e-6, ...bids.map((b) => b.size), ...asks.map((a) => a.size));

    const gpu = gpuRef.current;
    if (gpu && !useCanvasFallback) {
      const padX = 0.025;
      const padBottom = 0.12;
      const padTop = 0.08;
      const spanX = 1 - padX * 2;
      const spanY = 1 - padBottom - padTop;

      const xOf = (p: number) => padX + ((p - minP) / priceSpan) * spanX;
      const yOf = (q: number) => padBottom + (q / maxCum) * spanY;

      const writeQuad = (
        pos: Float32Array,
        col: Float32Array,
        vIdx: number,
        x0: number,
        y0: number,
        x1: number,
        y1: number,
        yBase: number,
        r: number,
        g: number,
        b: number
      ): number => {
        const base = vIdx * 3;
        // Triangle 1: (x0, yBase), (x0, y0), (x1, y1)
        pos[base] = x0; pos[base + 1] = yBase; pos[base + 2] = 0;
        pos[base + 3] = x0; pos[base + 4] = y0; pos[base + 5] = 0;
        pos[base + 6] = x1; pos[base + 7] = y1; pos[base + 8] = 0;
        // Triangle 2: (x0, yBase), (x1, y1), (x1, yBase)
        pos[base + 9] = x0; pos[base + 10] = yBase; pos[base + 11] = 0;
        pos[base + 12] = x1; pos[base + 13] = y1; pos[base + 14] = 0;
        pos[base + 15] = x1; pos[base + 16] = yBase; pos[base + 17] = 0;

        for (let k = 0; k < 6; k++) {
          const isTop = k === 1 || k === 2 || k === 4;
          const mult = isTop ? 1.0 : 0.25;
          col[base + k * 3] = r * mult;
          col[base + k * 3 + 1] = g * mult;
          col[base + k * 3 + 2] = b * mult;
        }
        return vIdx + 6;
      };

      // 1. Mutate Bid cumulative depth wall vertices in place (Emerald)
      let bVerts = 0;
      for (let i = bids.length - 1; i > 0; i--) {
        bVerts = writeQuad(
          gpu.bidWallPos,
          gpu.bidWallCol,
          bVerts,
          xOf(bids[i].price),
          yOf(bids[i].cumulative),
          xOf(bids[i - 1].price),
          yOf(bids[i - 1].cumulative),
          padBottom,
          0.06,
          0.78,
          0.52
        );
      }
      gpu.bidWallGeo.setDrawRange(0, bVerts);
      gpu.bidWallGeo.attributes.position.needsUpdate = true;
      gpu.bidWallGeo.attributes.color.needsUpdate = true;

      // 2. Mutate Ask cumulative depth wall vertices in place (Crimson)
      let aVerts = 0;
      for (let i = 0; i < asks.length - 1; i++) {
        aVerts = writeQuad(
          gpu.askWallPos,
          gpu.askWallCol,
          aVerts,
          xOf(asks[i].price),
          yOf(asks[i].cumulative),
          xOf(asks[i + 1].price),
          yOf(asks[i + 1].cumulative),
          padBottom,
          0.94,
          0.27,
          0.27
        );
      }
      gpu.askWallGeo.setDrawRange(0, aVerts);
      gpu.askWallGeo.attributes.position.needsUpdate = true;
      gpu.askWallGeo.attributes.color.needsUpdate = true;

      // 3. Mutate Individual Resting Order Book Depth Ladder Bars in place
      let barVerts = 0;
      const halfBarW = 0.0065;
      for (let i = 0; i < bids.length; i++) {
        const cx = xOf(bids[i].price);
        const topY = padBottom + (bids[i].size / maxSingle) * (spanY * 0.45);
        barVerts = writeQuad(
          gpu.barsPos,
          gpu.barsCol,
          barVerts,
          cx - halfBarW,
          topY,
          cx + halfBarW,
          topY,
          padBottom,
          0.2,
          0.88,
          0.62
        );
      }
      for (let i = 0; i < asks.length; i++) {
        const cx = xOf(asks[i].price);
        const topY = padBottom + (asks[i].size / maxSingle) * (spanY * 0.45);
        barVerts = writeQuad(
          gpu.barsPos,
          gpu.barsCol,
          barVerts,
          cx - halfBarW,
          topY,
          cx + halfBarW,
          topY,
          padBottom,
          0.98,
          0.42,
          0.42
        );
      }
      gpu.barsGeo.setDrawRange(0, barVerts);
      gpu.barsGeo.attributes.position.needsUpdate = true;
      gpu.barsGeo.attributes.color.needsUpdate = true;

      // 4. Mutate Mid-Price & Stoikov Micro-Price indicator lines in place
      const midX = xOf(ai.midPrice);
      gpu.midLinePos[0] = midX; gpu.midLinePos[1] = padBottom; gpu.midLinePos[2] = 0.5;
      gpu.midLinePos[3] = midX; gpu.midLinePos[4] = 1 - padTop; gpu.midLinePos[5] = 0.5;
      gpu.midLineGeo.attributes.position.needsUpdate = true;

      gpu.microLine.visible = showMicroPrice;
      if (showMicroPrice) {
        const microX = xOf(ai.microPrice);
        gpu.microLinePos[0] = microX; gpu.microLinePos[1] = padBottom; gpu.microLinePos[2] = 0.8;
        gpu.microLinePos[3] = microX; gpu.microLinePos[4] = 1 - padTop; gpu.microLinePos[5] = 0.8;
        gpu.microLineGeo.attributes.position.needsUpdate = true;
      }

      gpu.renderer.render(gpu.scene, gpu.camera);
      return;
    }

    // Automatic 2D Canvas fallback (for headless jsdom tests or non-WebGL browsers)
    const canvas = canvasFallbackRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#060b14';
    ctx.fillRect(0, 0, width, height);

    const padL = 12;
    const padR = 12;
    const padT = 16;
    const padB = 24;
    const plotW = width - padL - padR;
    const plotH = height - padT - padB;
    const pxToX = (p: number) => padL + ((p - minP) / priceSpan) * plotW;
    const qtyToY = (q: number) => padT + plotH - (q / maxCum) * plotH;

    const bidsSorted = [...bids].reverse();
    ctx.beginPath();
    ctx.moveTo(pxToX(bidsSorted[0].price), padT + plotH);
    for (const b of bidsSorted) ctx.lineTo(pxToX(b.price), qtyToY(b.cumulative));
    ctx.lineTo(pxToX(bids[0].price), padT + plotH);
    ctx.closePath();
    ctx.fillStyle = 'rgba(16, 185, 129, 0.35)';
    ctx.fill();

    ctx.beginPath();
    ctx.moveTo(pxToX(asks[0].price), padT + plotH);
    for (const a of asks) ctx.lineTo(pxToX(a.price), qtyToY(a.cumulative));
    ctx.lineTo(pxToX(asks[asks.length - 1].price), padT + plotH);
    ctx.closePath();
    ctx.fillStyle = 'rgba(239, 68, 68, 0.35)';
    ctx.fill();
  }, [orderBook, ai, width, height, maxLevels, showMicroPrice, useCanvasFallback, paused]);

  const handleMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    const bids = orderBook.bids.slice(0, maxLevels);
    const asks = orderBook.asks.slice(0, maxLevels);
    if (bids.length === 0 || asks.length === 0) return;
    const minP = bids[bids.length - 1].price;
    const maxP = asks[asks.length - 1].price;
    const p = minP + frac * (maxP - minP);
    onHoverInfo(`Level ~$${p.toFixed(2)} • OBI ${(ai.orderBookImbalance * 100).toFixed(1)}%`);
  };

  const bids = orderBook.bids.slice(0, maxLevels);
  const asks = orderBook.asks.slice(0, maxLevels);
  const minP = bids[bids.length - 1]?.price ?? ai.midPrice;
  const maxP = asks[asks.length - 1]?.price ?? ai.midPrice;

  return (
    <div
      style={{
        position: 'relative',
        width,
        height,
        overflow: 'hidden',
        background: '#060b14',
        display: paused ? 'none' : 'block',
      }}
      onMouseMove={handleMouseMove}
      onMouseLeave={() => onHoverInfo('')}
    >
      {useCanvasFallback ? (
        <canvas ref={canvasFallbackRef} style={{ width, height, display: 'block' }} />
      ) : (
        <div ref={mountRef} style={{ width, height }} />
      )}

      {/* Crisp Price & Micro-Price HUD Overlay */}
      <div
        style={{
          position: 'absolute',
          left: 10,
          right: 10,
          bottom: 4,
          display: 'flex',
          justifyContent: 'space-between',
          fontSize: 10,
          color: '#94a3b8',
          fontFamily: 'ui-monospace, monospace',
          pointerEvents: 'none',
        }}
      >
        <span>Bid {minP.toFixed(2)}</span>
        <span style={{ color: '#e2e8f0' }}>
          Mid {ai.midPrice.toFixed(2)} ({ai.spreadBps.toFixed(1)}bp)
          {showMicroPrice ? ` • μPx ${ai.microPrice.toFixed(2)}` : ''}
        </span>
        <span>Ask {maxP.toFixed(2)}</span>
      </div>
    </div>
  );
};

