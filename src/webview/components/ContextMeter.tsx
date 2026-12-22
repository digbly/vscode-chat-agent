/**
 * Compact context-window meter: ring + percent + used / window tokens, with
 * the exact estimate in a tooltip and in screen-reader text.
 */

import { t } from "../../i18n";
import type { ContextUsage } from "../../shared/types";
import { formatExactCount, formatTokenCount } from "../format";

export interface ContextMeterProps {
  context: ContextUsage;
  locale: string;
}

const RADIUS = 6.2;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

export function ContextMeter({ context, locale }: ContextMeterProps) {
  const rawPercent = Number.isFinite(context.percent) ? Math.round(context.percent) : 0;
  const percent = Math.max(0, rawPercent);
  const clamped = Math.min(100, percent);
  const offset = CIRCUMFERENCE * (1 - clamped / 100);
  const level = percent >= 90 ? "danger" : percent >= 75 ? "warn" : "ok";
  const usedExact = formatExactCount(context.usedTokens, locale);
  const windowExact = formatExactCount(context.windowTokens, locale);
  const tooltip = t(
    locale,
    "Context window: {{percent}}% used ({{used}} of {{window}} tokens estimated)",
    { percent, used: usedExact, window: windowExact },
  );

  return (
    <span className={`context-meter is-${level}`} title={tooltip}>
      <span className="sr-only">{tooltip}</span>
      <svg
        className="context-ring"
        width="18"
        height="18"
        viewBox="0 0 18 18"
        aria-hidden="true"
        focusable="false"
      >
        <circle
          cx="9"
          cy="9"
          r={RADIUS}
          fill="none"
          stroke="currentColor"
          strokeOpacity="0.22"
          strokeWidth="2.2"
        />
        <circle
          cx="9"
          cy="9"
          r={RADIUS}
          fill="none"
          stroke="currentColor"
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeDasharray={CIRCUMFERENCE.toFixed(2)}
          strokeDashoffset={offset.toFixed(2)}
          transform="rotate(-90 9 9)"
        />
      </svg>
      <span className="context-percent" aria-hidden="true">
        {percent}%
      </span>
      <span className="context-ratio" aria-hidden="true">
        {formatTokenCount(context.usedTokens)} / {formatTokenCount(context.windowTokens)}
      </span>
    </span>
  );
}
