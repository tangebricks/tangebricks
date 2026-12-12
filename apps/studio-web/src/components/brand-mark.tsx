import { useId } from "react";

export interface BrandMarkProps {
  /** Size and layout classes (for example `size-5 shrink-0`). */
  className?: string;
  "data-testid"?: string;
}

// The tb mark (brand concept 02, docs/brand/mark.svg), platinum on black. Decorative: the name beside it is the label.
// The gradient id comes from useId, so two marks on one page never share a definition.
export function BrandMark({ className = "size-5 shrink-0", "data-testid": testId }: BrandMarkProps) {
  const gradient = `tb-pl-${useId().replace(/[^\w-]/g, "")}`;
  return (
    <svg data-testid={testId} aria-hidden="true" focusable="false" viewBox="0 0 96 96" className={className}>
      <defs>
        <linearGradient id={gradient} gradientUnits="userSpaceOnUse" x1="0" y1="8" x2="0" y2="88">
          <stop offset="0" stopColor="var(--color-platinum-high)" />
          <stop offset=".55" stopColor="var(--color-platinum)" />
          <stop offset="1" stopColor="var(--color-platinum-low)" />
        </linearGradient>
      </defs>
      <path fill={`url(#${gradient})`} d="M12 18h16v20h16v3h10v8H44v3H28v18a4 4 0 0 0 4 4h8v14H30a18 18 0 0 1-18-18V52H4V38h8Z" />
      <path
        fill={`url(#${gradient})`}
        fillRule="evenodd"
        d="M48 8h18v30h4a24 24 0 0 1 24 24v2a24 24 0 0 1-24 24H48V53h10V37H48Zm18 46v18h4a8 8 0 0 0 8-8v-2a8 8 0 0 0-8-8Z"
      />
    </svg>
  );
}
