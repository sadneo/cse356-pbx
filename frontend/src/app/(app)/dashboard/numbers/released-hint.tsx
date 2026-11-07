"use client";

import { useId, useRef, useState } from "react";

const HINT =
  "Remove was used. The number keeps working until the prepaid period ends, then it is dropped.";

/**
 * Hover/focus explanation for Released. The numbers table scrolls horizontally, so the bubble is
 * `fixed` — an absolute tooltip would be clipped by the overflow wrapper.
 */
export function ReleasedHint() {
  const tooltipId = useId();
  const labelRef = useRef<HTMLSpanElement>(null);
  const [box, setBox] = useState<{ top: number; left: number } | null>(null);

  const show = (): void => {
    const rect = labelRef.current?.getBoundingClientRect();
    if (!rect) return;
    setBox({ top: rect.bottom + 6, left: rect.left });
  };

  const hide = (): void => setBox(null);

  return (
    <span className="ml-2 inline-block font-sans">
      <span
        ref={labelRef}
        tabIndex={0}
        aria-describedby={box ? tooltipId : undefined}
        className="cursor-help text-xs text-slate-500 underline decoration-dotted decoration-slate-400"
        onMouseEnter={show}
        onMouseLeave={hide}
        onFocus={show}
        onBlur={hide}
      >
        Released
      </span>
      {box ? (
        <span
          id={tooltipId}
          role="tooltip"
          className="fixed z-50 w-64 rounded-md border border-slate-200 bg-white px-2 py-1.5 text-left text-xs font-normal text-slate-700 shadow-md"
          style={{ top: box.top, left: box.left }}
        >
          {HINT}
        </span>
      ) : null}
    </span>
  );
}
