import React, { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { AssetNode3D, TopologyEdge } from '@quantbosphorus/quant-core';

export interface ThreeMstNetworkProps {
  width: number;
  height: number;
  nodes: AssetNode3D[];
  edges: TopologyEdge[];
  selectedAsset: string;
  autoRotate: boolean;
  isCrisis: boolean;
  paused?: boolean;
  onSelectAsset: (assetId: string) => void;
}

const MAX_NODES = 24;
const MAX_EDGES = 96;
const MAX_PULSES = 24;

interface PreallocatedNetworkGpu {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  edgeGeo: THREE.BufferGeometry;
  edgePos: Float32Array;
  edgeCol: Float32Array;
  nodeInstanced: THREE.InstancedMesh;
  pulseInstanced: THREE.InstancedMesh;
  scratchMatrix: THREE.Matrix4;
  scratchScale: THREE.Vector3;
  scratchQuat: THREE.Quaternion;
  scratchPos: THREE.Vector3;
  scratchColor: THREE.Color;
  pulseEndpoints: Array<{ from: THREE.Vector3; to: THREE.Vector3; offset: number }>;
  nodeAssetIds: string[];
}

/**
 * Zero-Allocation Three.js WebGL 3D Mantegna Minimum Spanning Tree Renderer.
 * Pre-allocates static LineSegments BufferGeometry + InstancedMesh nodes & pulses
 * once on mount and mutates Float32Array & instanceMatrix directly in place on every tick.
 */
export const ThreeMstNetwork: React.FC<ThreeMstNetworkProps> = ({
  width,
  height,
  nodes,
  edges,
  selectedAsset,
  autoRotate,
  isCrisis,
  paused = false,
  onSelectAsset,
}) => {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const [webglFailed, setWebglFailed] = useState(false);
  const orbitRef = useRef({ theta: 0.5, phi: 1.08, radius: 8.6, dragging: false, lastX: 0, lastY: 0 });
  const pulsePhaseRef = useRef(0);
  const autoRotateRef = useRef(autoRotate);
  const isCrisisRef = useRef(isCrisis);
  const pausedRef = useRef(paused);
  const rafIdRef = useRef<number>(0);
  const animateRef = useRef<(() => void) | null>(null);
  autoRotateRef.current = autoRotate;
  isCrisisRef.current = isCrisis;
  pausedRef.current = paused;

  const gpuRef = useRef<PreallocatedNetworkGpu | null>(null);

  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    } catch {
      setWebglFailed(true);
      return;
    }

    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(Math.max(120, width), Math.max(120, height));
    container.innerHTML = '';
    container.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(45, Math.max(1, width) / Math.max(1, height), 0.1, 100);
    scene.add(new THREE.AmbientLight(0xdbeafe, 0.92));
    const light = new THREE.PointLight(0x38bdf8, 1.35, 40);
    light.position.set(5, 8, 6);
    scene.add(light);

    // Pre-allocated LineSegments BufferGeometry for all MST + context edges
    const edgePos = new Float32Array(MAX_EDGES * 2 * 3);
    const edgeCol = new Float32Array(MAX_EDGES * 2 * 3);
    const edgeGeo = new THREE.BufferGeometry();
    const posAttr = new THREE.BufferAttribute(edgePos, 3);
    posAttr.setUsage(THREE.DynamicDrawUsage);
    const colAttr = new THREE.BufferAttribute(edgeCol, 3);
    colAttr.setUsage(THREE.DynamicDrawUsage);
    edgeGeo.setAttribute('position', posAttr);
    edgeGeo.setAttribute('color', colAttr);
    edgeGeo.setDrawRange(0, 0);

    const edgeMat = new THREE.LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.85,
    });
    const edgeLines = new THREE.LineSegments(edgeGeo, edgeMat);
    edgeLines.frustumCulled = false;

    // Pre-allocated InstancedMesh for asset spheres
    const nodeGeo = new THREE.SphereGeometry(1, 16, 16);
    const nodeMat = new THREE.MeshPhongMaterial({ color: 0xffffff, shininess: 55 });
    const nodeInstanced = new THREE.InstancedMesh(nodeGeo, nodeMat, MAX_NODES);
    nodeInstanced.count = 0;
    nodeInstanced.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    nodeInstanced.frustumCulled = false;

    // Pre-allocated InstancedMesh for animated contagion pulses along MST edges
    const pulseGeo = new THREE.SphereGeometry(0.08, 10, 10);
    const pulseMat = new THREE.MeshBasicMaterial({ color: 0x38bdf8 });
    const pulseInstanced = new THREE.InstancedMesh(pulseGeo, pulseMat, MAX_PULSES);
    pulseInstanced.count = 0;
    pulseInstanced.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    pulseInstanced.frustumCulled = false;

    scene.add(edgeLines, nodeInstanced, pulseInstanced);

    const gpu: PreallocatedNetworkGpu = {
      renderer,
      scene,
      camera,
      edgeGeo,
      edgePos,
      edgeCol,
      nodeInstanced,
      pulseInstanced,
      scratchMatrix: new THREE.Matrix4(),
      scratchScale: new THREE.Vector3(),
      scratchQuat: new THREE.Quaternion(),
      scratchPos: new THREE.Vector3(),
      scratchColor: new THREE.Color(),
      pulseEndpoints: [],
      nodeAssetIds: [],
    };
    gpuRef.current = gpu;

    const animate = () => {
      if (pausedRef.current) {
        rafIdRef.current = 0;
        return;
      }
      rafIdRef.current = requestAnimationFrame(animate);
      if (autoRotateRef.current && !orbitRef.current.dragging) {
        orbitRef.current.theta += 0.005;
      }

      // Mutate contagion pulse matrices directly in place at 60fps
      pulsePhaseRef.current = (pulsePhaseRef.current + (isCrisisRef.current ? 0.022 : 0.011)) % 1;
      const eps = gpu.pulseEndpoints;
      for (let i = 0; i < eps.length; i++) {
        const t = (pulsePhaseRef.current + eps[i].offset) % 1;
        gpu.scratchPos.lerpVectors(eps[i].from, eps[i].to, t);
        gpu.scratchMatrix.makeTranslation(gpu.scratchPos.x, gpu.scratchPos.y, gpu.scratchPos.z);
        gpu.pulseInstanced.setMatrixAt(i, gpu.scratchMatrix);
      }
      if (eps.length > 0) {
        gpu.pulseInstanced.instanceMatrix.needsUpdate = true;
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
      edgeGeo.dispose();
      nodeGeo.dispose();
      pulseGeo.dispose();
      edgeMat.dispose();
      nodeMat.dispose();
      pulseMat.dispose();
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
    const w = Math.max(120, width);
    const h = Math.max(120, height);
    gpu.renderer.setSize(w, h);
    gpu.camera.aspect = w / h;
    gpu.camera.updateProjectionMatrix();
  }, [width, height]);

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

  // Zero-Allocation In-Place Edge Float32Array & InstancedMesh Node Mutation
  useEffect(() => {
    const gpu = gpuRef.current;
    if (!gpu) return;

    let vPtr = 0;
    let activeEdgeVerts = 0;
    const pulseEps: Array<{ from: THREE.Vector3; to: THREE.Vector3; offset: number }> = [];

    for (let i = 0; i < edges.length && activeEdgeVerts < MAX_EDGES * 2; i++) {
      const edge = edges[i];
      const src = nodes[edge.sourceIndex];
      const dst = nodes[edge.targetIndex];
      if (!src || !dst) continue;

      gpu.edgePos[vPtr] = src.x;
      gpu.edgePos[vPtr + 1] = src.y;
      gpu.edgePos[vPtr + 2] = src.z;
      gpu.edgePos[vPtr + 3] = dst.x;
      gpu.edgePos[vPtr + 4] = dst.y;
      gpu.edgePos[vPtr + 5] = dst.z;

      const r = edge.isMst ? (isCrisis ? 0.94 : 0.96) : 0.14;
      const g = edge.isMst ? (isCrisis ? 0.27 : 0.62) : 0.44;
      const b = edge.isMst ? (isCrisis ? 0.27 : 0.04) : 0.62;
      gpu.edgeCol[vPtr] = r;
      gpu.edgeCol[vPtr + 1] = g;
      gpu.edgeCol[vPtr + 2] = b;
      gpu.edgeCol[vPtr + 3] = r;
      gpu.edgeCol[vPtr + 4] = g;
      gpu.edgeCol[vPtr + 5] = b;

      vPtr += 6;
      activeEdgeVerts += 2;

      if (edge.isMst && pulseEps.length < MAX_PULSES) {
        pulseEps.push({
          from: new THREE.Vector3(src.x, src.y, src.z),
          to: new THREE.Vector3(dst.x, dst.y, dst.z),
          offset: (i * 0.17) % 1,
        });
      }
    }

    gpu.edgeGeo.setDrawRange(0, activeEdgeVerts);
    gpu.edgeGeo.attributes.position.needsUpdate = true;
    gpu.edgeGeo.attributes.color.needsUpdate = true;
    gpu.pulseEndpoints = pulseEps;
    gpu.pulseInstanced.count = pulseEps.length;

    const activeNodes = Math.min(MAX_NODES, nodes.length);
    gpu.nodeInstanced.count = activeNodes;
    gpu.nodeAssetIds = [];
    for (let i = 0; i < activeNodes; i++) {
      const nd = nodes[i];
      const isSelected = nd.id === selectedAsset;
      const radius = 0.2 + nd.eigenvectorCentrality * 0.35 + (isSelected ? 0.08 : 0);
      gpu.scratchPos.set(nd.x, nd.y, nd.z);
      gpu.scratchScale.set(radius, radius, radius);
      gpu.scratchMatrix.compose(gpu.scratchPos, gpu.scratchQuat, gpu.scratchScale);
      gpu.nodeInstanced.setMatrixAt(i, gpu.scratchMatrix);

      gpu.scratchColor.setHex(
        isSelected ? 0xf59e0b : nd.lastReturnPct >= 0 ? 0x10b981 : 0xef4444
      );
      gpu.nodeInstanced.setColorAt(i, gpu.scratchColor);
      gpu.nodeAssetIds.push(nd.id);
    }
    gpu.nodeInstanced.instanceMatrix.needsUpdate = true;
    if (gpu.nodeInstanced.instanceColor) {
      gpu.nodeInstanced.instanceColor.needsUpdate = true;
    }
  }, [nodes, edges, selectedAsset, isCrisis]);

  const handleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const gpu = gpuRef.current;
    const el = mountRef.current;
    if (!gpu || !el) return;
    const rect = el.getBoundingClientRect();
    const mouse = new THREE.Vector2(
      ((e.clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1,
      -((e.clientY - rect.top) / Math.max(1, rect.height)) * 2 + 1
    );
    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera(mouse, gpu.camera);
    const hits = raycaster.intersectObject(gpu.nodeInstanced, false);
    if (hits.length > 0 && hits[0].instanceId !== undefined) {
      const assetId = gpu.nodeAssetIds[hits[0].instanceId];
      if (assetId) onSelectAsset(assetId);
    }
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
          background: '#080e1a',
          color: '#94a3b8',
          fontSize: 11,
          fontFamily: 'monospace',
        }}
      >
        3D Mantegna MST ({nodes.length} nodes / {edges.filter((e) => e.isMst).length} MST edges)
      </div>
    );
  }

  return (
    <div
      style={{
        position: 'relative',
        width,
        height,
        cursor: 'grab',
        userSelect: 'none',
        display: paused ? 'none' : 'block',
      }}
      onClick={handleClick}
      onPointerDown={(e) => {
        orbitRef.current.dragging = true;
        orbitRef.current.lastX = e.clientX;
        orbitRef.current.lastY = e.clientY;
      }}
      onPointerMove={(e) => {
        if (!orbitRef.current.dragging) return;
        const dx = e.clientX - orbitRef.current.lastX;
        const dy = e.clientY - orbitRef.current.lastY;
        orbitRef.current.lastX = e.clientX;
        orbitRef.current.lastY = e.clientY;
        orbitRef.current.theta -= dx * 0.008;
        orbitRef.current.phi = Math.max(0.2, Math.min(Math.PI - 0.2, orbitRef.current.phi - dy * 0.008));
      }}
      onPointerUp={() => {
        orbitRef.current.dragging = false;
      }}
      onWheel={(e) => {
        orbitRef.current.radius = Math.max(4.5, Math.min(16, orbitRef.current.radius + e.deltaY * 0.006));
      }}
    >
      <div ref={mountRef} style={{ width: '100%', height: '100%' }} />
      <div
        style={{
          position: 'absolute',
          bottom: 6,
          left: 8,
          right: 8,
          display: 'flex',
          flexWrap: 'wrap',
          gap: 4,
          pointerEvents: 'auto',
        }}
      >
        {nodes.map((nd) => (
          <button
            key={nd.id}
            type="button"
            onClick={(ev) => {
              ev.stopPropagation();
              onSelectAsset(nd.id);
            }}
            style={{
              background: nd.id === selectedAsset ? 'rgba(245, 158, 11, 0.25)' : 'rgba(9, 14, 24, 0.78)',
              border: nd.id === selectedAsset ? '1px solid #f59e0b' : '1px solid #1e293b',
              color: nd.lastReturnPct >= 0 ? '#6ee7b7' : '#fca5a5',
              fontSize: 9,
              padding: '1px 5px',
              borderRadius: 3,
              cursor: 'pointer',
              fontFamily: 'monospace',
            }}
          >
            {nd.id} {(nd.hrpWeight * 100).toFixed(0)}%
          </button>
        ))}
      </div>
    </div>
  );
};
