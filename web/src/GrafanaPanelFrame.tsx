import React, { useEffect, useRef, useState } from 'react';

export interface GrafanaPanelFrameProps {
  title: string;
  subtitle?: string;
  badge?: string;
  height?: number;
  expandedHeight?: number;
  toolbarExtra?: React.ReactNode;
  onBackToSummary?: () => void;
  children: (dims: { width: number; height: number }) => React.ReactNode;
}

/**
 * Authentic Dark Institutional Grafana Panel Container with ResizeObserver.
 * Measures exact pixel width so Three.js WebGL viewports, Canvas heatmaps, SVG fan cones,
 * and side slice drawers render with zero simplification and crisp pixel alignment.
 */
export const GrafanaPanelFrame: React.FC<GrafanaPanelFrameProps> = ({
  title,
  subtitle,
  badge = 'GRAFANA LIVE PANEL',
  height = 610,
  expandedHeight = 760,
  toolbarExtra,
  onBackToSummary,
  children,
}) => {
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [measuredWidth, setMeasuredWidth] = useState<number>(980);
  const [expanded, setExpanded] = useState<boolean>(false);

  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;

    const updateWidth = () => {
      const w = Math.floor(el.clientWidth);
      if (w >= 240) {
        setMeasuredWidth(w);
      }
    };

    updateWidth();

    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => updateWidth());
      ro.observe(el);
      return () => ro.disconnect();
    }

    if (typeof window !== 'undefined') {
      window.addEventListener('resize', updateWidth);
      return () => window.removeEventListener('resize', updateWidth);
    }
    return undefined;
  }, []);

  const activeHeight = expanded ? expandedHeight : height;

  return (
    <section
      data-testid="grafana-panel-frame"
      style={{
        background: '#060B14',
        border: '1px solid rgba(56, 189, 248, 0.28)',
        borderRadius: 10,
        overflow: 'hidden',
        boxShadow: '0 14px 36px rgba(15, 23, 42, 0.22)',
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      {/* Institutional Grafana Panel Chrome Header */}
      <div
        style={{
          background: 'linear-gradient(90deg, #0B1220 0%, #0F1A2E 100%)',
          borderBottom: '1px solid rgba(56, 189, 248, 0.24)',
          padding: '9px 14px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
          flexWrap: 'wrap',
          color: '#F8FAFC',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <span
            style={{
              width: 8,
              height: 8,
              borderRadius: '50%',
              background: '#10B981',
              boxShadow: '0 0 8px #10B981',
              display: 'inline-block',
            }}
          />
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <strong style={{ fontSize: 13.5, letterSpacing: '-0.01em', color: '#F8FAFC' }}>{title}</strong>
              <span
                className="mono"
                style={{
                  fontSize: 9.5,
                  fontWeight: 700,
                  padding: '2px 7px',
                  borderRadius: 4,
                  background: 'rgba(56, 189, 248, 0.16)',
                  border: '1px solid rgba(56, 189, 248, 0.4)',
                  color: '#7DD3FC',
                }}
              >
                {badge}
              </span>
            </div>
            {subtitle && (
              <div className="mono" style={{ fontSize: 10.5, color: '#94A3B8', marginTop: 2 }}>
                {subtitle}
              </div>
            )}
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
          {toolbarExtra}
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="mono"
            style={{
              background: 'rgba(15, 23, 42, 0.85)',
              border: '1px solid #334155',
              color: '#CBD5E1',
              borderRadius: 5,
              padding: '4px 9px',
              fontSize: 10.5,
              cursor: 'pointer',
            }}
          >
            {expanded ? '⊟ Compact Height' : '⊞ Expand Height'}
          </button>
          {onBackToSummary && (
            <button
              type="button"
              onClick={onBackToSummary}
              className="mono"
              style={{
                background: 'rgba(56, 189, 248, 0.14)',
                border: '1px solid rgba(56, 189, 248, 0.45)',
                color: '#E0F2FE',
                borderRadius: 5,
                padding: '4px 10px',
                fontSize: 10.5,
                fontWeight: 700,
                cursor: 'pointer',
              }}
            >
              ← Dashboard Summary
            </button>
          )}
        </div>
      </div>

      {/* Responsive Full-Detail Grafana Panel Viewport */}
      <div
        ref={bodyRef}
        style={{
          width: '100%',
          height: activeHeight,
          position: 'relative',
          overflow: 'hidden',
          background: '#060B14',
        }}
      >
        {children({ width: measuredWidth, height: activeHeight })}
      </div>
    </section>
  );
};
