"use client";

import React, { useId } from "react";

interface SparklineProps {
  values: number[];
  changePct: number | null;
  width?: number;
  height?: number;
  showEndDot?: boolean;
  className?: string;
}

export function Sparkline({
  values,
  changePct,
  width = 76,
  height = 28,
  showEndDot = false,
  className,
}: SparklineProps) {
  const gradId = useId();

  if (values.length < 2) {
    return (
      <div
        style={{ width, height }}
        className={`flex items-center justify-center text-[10px] text-slate-400 ${className ?? ""}`}
        aria-label="暂无5日走势"
      >
        —
      </div>
    );
  }

  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const padY = 3;
  const usableH = height - padY * 2;
  const padX = showEndDot ? 4 : 2;
  const usableW = width - padX * 2;

  const coords = values.map((val, idx) => {
    const x = padX + (idx / (values.length - 1)) * usableW;
    const y = padY + (1 - (val - min) / span) * usableH;
    return { x, y };
  });

  const polylinePoints = coords.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
  const last = coords[coords.length - 1];
  const areaPath = [
    `M ${coords[0].x.toFixed(1)} ${height - 1}`,
    ...coords.map((p) => `L ${p.x.toFixed(1)} ${p.y.toFixed(1)}`),
    `L ${last.x.toFixed(1)} ${height - 1}`,
    "Z",
  ].join(" ");

  const stroke =
    changePct !== null && changePct > 0
      ? "#dc2626"
      : changePct !== null && changePct < 0
      ? "#059669"
      : "#64748b";

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className={className}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={stroke} stopOpacity="0.18" />
          <stop offset="100%" stopColor={stroke} stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={areaPath} fill={`url(#${gradId})`} />
      <polyline
        fill="none"
        stroke={stroke}
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        points={polylinePoints}
      />
      {showEndDot ? (
        <circle cx={last.x} cy={last.y} r="2.8" fill={stroke} />
      ) : null}
    </svg>
  );
}
