/**
 * Inline SVG icon set. Icons inherit `currentColor` and stay decorative
 * (`aria-hidden`) so surrounding text or explicit labels carry the meaning.
 */

import type { ReactNode, SVGProps } from "react";

export interface IconProps extends Omit<SVGProps<SVGSVGElement>, "children"> {
  size?: number;
}

function Icon({ size = 16, children, ...rest }: IconProps & { children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      {...rest}
    >
      {children}
    </svg>
  );
}

export function HistoryIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M2.5 8a5.5 5.5 0 1 0 1.7-3.96" />
      <path d="M2.5 2.75v2.5H5" />
      <path d="M8 5v3.1l2 1.3" />
    </Icon>
  );
}

export function FolderIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M2 4.25A1.25 1.25 0 0 1 3.25 3h2.9c.4 0 .78.19 1.02.51l.6.8h4.98A1.25 1.25 0 0 1 14 5.56v6.19A1.25 1.25 0 0 1 12.75 13h-9.5A1.25 1.25 0 0 1 2 11.75v-7.5Z" />
    </Icon>
  );
}

export function PlusIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M8 3.25v9.5M3.25 8h9.5" />
    </Icon>
  );
}

export function CompactIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M2.75 5.25h10.5M2.75 10.75h10.5" />
      <path d="M6.25 2.5 8 4.25 9.75 2.5M6.25 13.5 8 11.75l1.75 1.75" />
    </Icon>
  );
}

export function GearIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <circle cx="8" cy="8" r="2.15" />
      <path d="M8 1.9v1.35M8 12.75v1.35M1.9 8h1.35M12.75 8h1.35M3.69 3.69l.95.95M11.36 11.36l.95.95M12.31 3.69l-.95.95M4.64 11.36l-.95.95" />
    </Icon>
  );
}

export function SignOutIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M6.25 2.75H4.5A1.25 1.25 0 0 0 3.25 4v8a1.25 1.25 0 0 0 1.25 1.25h1.75" />
      <path d="M10 5.25 12.75 8 10 10.75M12.75 8H6.5" />
    </Icon>
  );
}

export function ChevronDownIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="m4 6.25 4 3.9 4-3.9" />
    </Icon>
  );
}

export function ChevronRightIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="m6.25 4 3.9 4-3.9 4" />
    </Icon>
  );
}

export function ArrowDownIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M8 2.75v10.5M4.25 9.5 8 13.25l3.75-3.75" />
    </Icon>
  );
}

export function SendIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M8 13V3.25M4 7.25 8 3.25l4 4" />
    </Icon>
  );
}

export function StopIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <rect x="4.25" y="4.25" width="7.5" height="7.5" rx="1.5" fill="currentColor" stroke="none" />
    </Icon>
  );
}

export function CopyIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.6" />
      <path d="M10.5 5V3.2a1.2 1.2 0 0 0-1.2-1.2H3.2A1.2 1.2 0 0 0 2 3.2v6.1a1.2 1.2 0 0 0 1.2 1.2H5" />
    </Icon>
  );
}

export function CheckIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="m3 8.25 3.25 3.25L13 4.75" />
    </Icon>
  );
}

export function CloseIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="m3.75 3.75 8.5 8.5M12.25 3.75l-8.5 8.5" />
    </Icon>
  );
}

export function AlertTriangleIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M8 2.25 13.9 12.5H2.1L8 2.25Z" />
      <path d="M8 6.1v3.05M8 11.15h.01" />
    </Icon>
  );
}

export function AlertCircleIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <circle cx="8" cy="8" r="6" />
      <path d="M8 4.9v3.55M8 11.1h.01" />
    </Icon>
  );
}

export function InfoIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <circle cx="8" cy="8" r="6" />
      <path d="M8 7.4v3.35M8 4.9h.01" />
    </Icon>
  );
}

export function HelpIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <circle cx="8" cy="8" r="6" />
      <path d="M6.15 6.1a1.9 1.9 0 0 1 3.7.55c0 1.3-1.85 1.6-1.85 2.65M8 11.35h.01" />
    </Icon>
  );
}

export function FileIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M4 2.5h4.9L12.5 6v7.25a.75.75 0 0 1-.75.75H4a.75.75 0 0 1-.75-.75v-10A.75.75 0 0 1 4 2.5Z" />
      <path d="M8.75 2.6V6h3.4" />
    </Icon>
  );
}

export function PencilIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="m10.9 2.9 2.2 2.2-7.3 7.3-2.9.7.7-2.9 7.3-7.3Z" />
    </Icon>
  );
}

export function TrashIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M2.9 4.25h10.2M6.25 4.25V3.1a.85.85 0 0 1 .85-.85h1.8a.85.85 0 0 1 .85.85v1.15" />
      <path d="M4 4.25 4.55 13a.9.9 0 0 0 .9.8h5.1a.9.9 0 0 0 .9-.8L12 4.25M6.6 6.9v4M9.4 6.9v4" />
    </Icon>
  );
}

export function BanIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <circle cx="8" cy="8" r="6" />
      <path d="m3.85 3.85 8.3 8.3" />
    </Icon>
  );
}

export function TerminalIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <rect x="2" y="2.9" width="12" height="10.2" rx="1.6" />
      <path d="m5 6.25 2 1.9-2 1.9M8.4 10.2h2.6" />
    </Icon>
  );
}

export function QueueIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M2.9 4.25h10.2M2.9 8h6.1M2.9 11.75h4.1" />
      <path d="M11.25 7.4v2.35l1.6 1" />
    </Icon>
  );
}

export function SparklesIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M7 2.4 8.1 5.4 11.1 6.5 8.1 7.6 7 10.6 5.9 7.6 2.9 6.5 5.9 5.4 7 2.4Z" />
      <path d="M11.75 9.4 12.45 11.05 14.1 11.75 12.45 12.45 11.75 14.1 11.05 12.45 9.4 11.75 11.05 11.05 11.75 9.4Z" />
    </Icon>
  );
}

export function BookIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M2.6 3.2A1.2 1.2 0 0 1 3.8 2h8.4a1.2 1.2 0 0 1 1.2 1.2v9.1a.7.7 0 0 1-.74.7 11.2 11.2 0 0 0-4.66.94 11.2 11.2 0 0 0-4.66-.94.7.7 0 0 1-.74-.7V3.2Z" />
      <path d="M8 2.4v9.5" />
    </Icon>
  );
}

export function BugIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <rect x="4.75" y="5.1" width="6.5" height="8.1" rx="3.1" />
      <path d="M5.1 6.9H2.9M11.4 6.9H13.6M4.95 3.35 6.25 4.7M11.05 3.35 9.75 4.7M5 10.25H2.8M11 10.25h2.2" />
    </Icon>
  );
}

export function WandIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="m2.9 13.1 7.3-7.3 2.9 2.9-7.3 7.3-2.9-.7.7-2.2Z" />
      <path d="M10.2 2.2v1.6M12.8 3.4l-1.1 1.1M13.8 6h-1.6" />
    </Icon>
  );
}

/** Spinning ring used for loading / running indicators. */
export function Spinner({ size = 14, className }: { size?: number; className?: string }) {
  return (
    <svg
      className={className ? `spinner ${className}` : "spinner"}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeOpacity="0.28" strokeWidth="1.8" />
      <path d="M13.5 8A5.5 5.5 0 0 0 8 2.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}
