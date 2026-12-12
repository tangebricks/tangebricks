import { Button as ButtonPrimitive } from "@base-ui/react/button";
import { SpinnerGapIcon } from "@phosphor-icons/react";
import type { Icon } from "@phosphor-icons/react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import type { ComponentPropsWithRef, KeyboardEvent, MouseEvent, ReactNode } from "react";
import { useMergedRef, useTruncated } from "./lib/hooks.ts";
import { FOCUS_RING, HOVER_MOTION, cn } from "./lib/utils.ts";
import { Tooltip } from "./tooltip.tsx";

// Button (component-specs 1). Variants: primary (platinum, at most one per region), secondary, ghost (toolbars),
// danger (only the final confirm of a destructive action), and icon-only (a tooltip and an aria-label). 32px, or 28px
// in dense toolbars. Loading keeps the label and the width and swaps the icon for a spinner. Disabled is never silent:
// the reason is in a tooltip and in the accessible description, and shown as text beside the main action.

type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
type ButtonSize = "default" | "dense";

const VARIANT: Record<ButtonVariant, string> = {
  primary: "platinum text-on-platinum not-aria-disabled:hover:brightness-110",
  secondary: "raised ring-1 ring-border-2 text-text-primary not-aria-disabled:hover:ring-border-3 not-aria-disabled:hover:brightness-125",
  ghost: "bg-transparent text-text-secondary not-aria-disabled:hover:bg-surface-3 not-aria-disabled:hover:text-text-primary",
  danger: "bg-status-danger text-on-platinum not-aria-disabled:hover:brightness-110",
};

const SIZE: Record<ButtonSize, { label: string; iconOnly: string }> = {
  default: { label: "h-control-height px-3", iconOnly: "size-control-height" },
  dense: { label: "h-control-height-dense px-2", iconOnly: "size-control-height-dense" },
};

interface ButtonBaseProps extends Omit<ComponentPropsWithRef<"button">, "children" | "disabled" | "className"> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** A Phosphor icon before the label (16px, regular weight). */
  icon?: Icon;
  /** A keyboard hint after the label ("Ctrl+K"); hidden below 1180px. */
  kbd?: string;
  /** Keeps the label and the width, shows a spinner in place of the icon, and stops activation (aria-busy). */
  loading?: boolean;
  /** Layout classes only (margins, flex placement); the look comes from the variant. */
  className?: string;
  /**
   * Where a disabled button's reason shows. `inline` puts it as text beside the button as well as in the tooltip; it is
   * the default for primary and danger buttons, which are a region's main action.
   */
  reasonPlacement?: "tooltip" | "inline";
  /** A tooltip while the button is enabled ("Undo: Rename step (Ctrl+Z)"); a disabled button shows its reason instead. */
  tooltip?: string;
}

type ButtonLabelProps =
  | { iconOnly?: false; children: ReactNode }
  | {
      /** Only the icon shows; the label is the aria-label and the tooltip. */
      iconOnly: true;
      icon: Icon;
      "aria-label": string;
      children?: never;
    };

/** Disabled is never silent: a button that can be disabled always carries the reason. */
type ButtonDisabledProps = { disabled?: false; disabledReason?: undefined } | { disabled: boolean; disabledReason: string };

export type ButtonProps = ButtonBaseProps & ButtonLabelProps & ButtonDisabledProps;

export function Button(props: ButtonProps) {
  const {
    variant = "secondary",
    size = "default",
    icon: IconComponent,
    kbd,
    loading = false,
    className,
    reasonPlacement,
    tooltip,
    iconOnly = false,
    children,
    disabled = false,
    disabledReason,
    ref,
    type = "button",
    onClick,
    ...rest
  } = props;
  const reasonId = useId();
  const own = useRef<HTMLButtonElement>(null);
  const mergedRef = useMergedRef(own, ref);
  const [labelElement, setLabelElement] = useState<HTMLSpanElement | null>(null);
  const truncated = useTruncated(labelElement, children);

  if (import.meta.env.DEV && iconOnly && !rest["aria-label"]) console.warn("Button: an icon-only button needs an aria-label.");

  // Loading locks the width the button had just before it started, so the spinner swap never moves the layout. The
  // width is kept current while idle (fonts loading, a new label), and a button that mounts loading keeps its own.
  const idleWidth = useRef<number | null>(null);
  const [lockedWidth, setLockedWidth] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = own.current;
    if (!el || loading) return;
    const measure = () => {
      idleWidth.current = el.getBoundingClientRect().width || null;
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [loading, children]);
  useLayoutEffect(() => {
    setLockedWidth(loading ? idleWidth.current : null);
  }, [loading]);

  const showsReason = disabled && Boolean(disabledReason);
  const placement = reasonPlacement ?? (variant === "primary" || variant === "danger" ? "inline" : "tooltip");
  const describedBy = [rest["aria-describedby"], showsReason ? reasonId : undefined].filter(Boolean).join(" ") || undefined;
  const LeadingIcon = loading ? SpinnerGapIcon : IconComponent;
  // Loading is busy, not unavailable: the button keeps its look and focus, and nothing activates it. A button used as a
  // menu or popover trigger gets the trigger's handlers as props; while loading, the ones that open it (pointer and
  // mouse down, keys, click) are dropped, so a loading trigger opens nothing either.
  const activation = loading
    ? {
        onPointerDown: undefined,
        onMouseDown: undefined,
        onTouchStart: undefined,
        onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => {
          if (event.key === "Enter" || event.key === " " || event.key === "ArrowDown" || event.key === "ArrowUp") event.preventDefault();
        },
        onKeyUp: (event: KeyboardEvent<HTMLButtonElement>) => {
          if (event.key === " ") event.preventDefault();
        },
        onClick: (event: MouseEvent<HTMLButtonElement>) => event.preventDefault(),
      }
    : { onClick };

  const button = (
    <ButtonPrimitive
      {...rest}
      ref={mergedRef}
      type={type}
      disabled={disabled}
      focusableWhenDisabled
      {...activation}
      aria-busy={loading || undefined}
      aria-describedby={describedBy}
      data-variant={variant}
      data-size={size}
      data-loading={loading || undefined}
      style={lockedWidth !== null ? { ...rest.style, width: lockedWidth } : rest.style}
      className={cn(
        "relative inline-flex max-w-full shrink-0 items-center justify-center gap-2 rounded type-label whitespace-nowrap select-none",
        "not-aria-disabled:not-data-loading:active:press aria-disabled:cursor-not-allowed aria-disabled:opacity-50 data-loading:cursor-progress",
        HOVER_MOTION,
        FOCUS_RING,
        VARIANT[variant],
        iconOnly ? SIZE[size].iconOnly : SIZE[size].label,
        placement === "inline" ? undefined : className,
      )}
    >
      {LeadingIcon ? (
        <LeadingIcon
          size={16}
          aria-hidden="true"
          data-slot={loading ? "spinner" : "icon"}
          className={cn("shrink-0", loading && "animate-spin motion-reduce:animate-none")}
        />
      ) : null}
      {iconOnly ? null : (
        <span ref={setLabelElement} className="min-w-0 truncate">
          {children}
        </span>
      )}
      {kbd && !iconOnly ? <kbd className="shrink-0 rounded-sm elev-sunk px-1 type-micro text-text-secondary max-hints:hidden">{kbd}</kbd> : null}
    </ButtonPrimitive>
  );

  const tip = showsReason ? disabledReason : (tooltip ?? (iconOnly ? rest["aria-label"] : truncated ? children : null));
  // Always mounted, so a tooltip that comes and goes (a reason, a truncated label) never remounts the focused button.
  const withTip = (
    <Tooltip content={tip} disabled={!tip}>
      {button}
    </Tooltip>
  );

  // The tree around the button stays the same as `disabled` changes, so the focused button is never remounted.
  if (placement === "inline") {
    return (
      <span data-slot="button-with-reason" className={cn("inline-flex min-w-0 items-center gap-3", className)}>
        {withTip}
        {showsReason ? (
          <span id={reasonId} className="min-w-0 type-caption text-text-secondary">
            {disabledReason}
          </span>
        ) : null}
      </span>
    );
  }
  return (
    <>
      {withTip}
      {showsReason ? (
        <span id={reasonId} hidden>
          {disabledReason}
        </span>
      ) : null}
    </>
  );
}
