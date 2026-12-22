/**
 * Digbly brand mark, kept inline so the webview never requests an external
 * asset and the icon follows the same shape as the Activity Bar icon.
 */

export interface BrandMarkProps {
  size?: number;
  className?: string;
}

export function BrandMark({ size = 28, className }: BrandMarkProps) {
  const radius = Math.max(4, Math.round(size * 0.28));
  const glyph = Math.round(size * 0.64);
  return (
    <span
      className={className ? `brand-mark ${className}` : "brand-mark"}
      style={{ width: size, height: size, borderRadius: radius }}
      aria-hidden="true"
    >
      <svg
        width={glyph}
        height={glyph}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        focusable="false"
      >
        <path d="M4.5 6.2C4.5 4.985 5.485 4 6.7 4h10.6c1.215 0 2.2.985 2.2 2.2v7.6c0 1.215-.985 2.2-2.2 2.2h-4.94l-3.02 3.02c-.63.63-1.71.184-1.71-.707V16H6.7c-1.215 0-2.2-.985-2.2-2.2V6.2Z" />
        <path d="M9 8.6 6.8 10.8 9 13M15 8.6l2.2 2.2L15 13M12.9 7.9l-1.8 5.8" />
      </svg>
    </span>
  );
}
