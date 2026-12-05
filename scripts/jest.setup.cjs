require('@testing-library/jest-dom');
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// Clean HTML5 Canvas & WebGL mock for jsdom so Three.js & 2D Canvas panels test reliably
if (typeof HTMLCanvasElement !== 'undefined') {
  HTMLCanvasElement.prototype.getContext = function getContext(contextType) {
    if (contextType === '2d') {
      return {
        canvas: this,
        clearRect: jest.fn(),
        fillRect: jest.fn(),
        strokeRect: jest.fn(),
        beginPath: jest.fn(),
        moveTo: jest.fn(),
        lineTo: jest.fn(),
        closePath: jest.fn(),
        stroke: jest.fn(),
        fill: jest.fn(),
        arc: jest.fn(),
        rect: jest.fn(),
        clip: jest.fn(),
        save: jest.fn(),
        restore: jest.fn(),
        scale: jest.fn(),
        setTransform: jest.fn(),
        translate: jest.fn(),
        rotate: jest.fn(),
        fillText: jest.fn(),
        strokeText: jest.fn(),
        measureText: jest.fn(() => ({ width: 40 })),
        setLineDash: jest.fn(),
        createLinearGradient: jest.fn(() => ({ addColorStop: jest.fn() })),
        createRadialGradient: jest.fn(() => ({ addColorStop: jest.fn() })),
        createImageData: jest.fn((w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) })),
        putImageData: jest.fn(),
        drawImage: jest.fn(),
        imageSmoothingEnabled: true,
        fillStyle: '#000',
        strokeStyle: '#000',
        lineWidth: 1,
        font: '10px monospace',
        textAlign: 'left',
        textBaseline: 'alphabetic',
        globalAlpha: 1,
      };
    }
    return null;
  };
}

if (typeof window !== 'undefined' && typeof window.ResizeObserver === 'undefined') {
  window.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}
