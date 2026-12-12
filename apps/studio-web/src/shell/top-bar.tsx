import type { ReactNode } from "react";
import { Button } from "../ui/button.tsx";
import { PaletteTrigger } from "../ui/command-palette.tsx";

// Story 7.7 (EXPERIENCE.md Shell, DESIGN.md Components: Top bar): the 52px top bar across the full width, translucent
// black with a backdrop blur. Left to right, and nothing else: the brand, the project switcher, the environment chip,
// search (Ctrl+K opens the command palette), Deploy (the one primary action) and the account menu. It stays on one line:
// as the window narrows the search shrinks first, down to 150px, then the keyboard hints hide (below 1180px), then the
// project name and the environment chip truncate. Every signal the old bar showed as a badge is in the environment
// chip's menu; undo and redo are Ctrl+Z and Ctrl+Shift+Z (story 13.1 removed the legacy page tools strip; sync status is in the environment chip, story 7.9). Props only.

export interface TopBarProps {
  /** The project switcher (ProjectSwitcher). */
  projectSwitcher: ReactNode;
  /** The environment chip (EnvironmentChip). */
  environment: ReactNode;
  onOpenSearch: () => void;
  onDeploy: () => void;
  /** Why Deploy is unavailable, shown beside it; Deploy is enabled when this is absent. */
  deployDisabledReason?: string;
  /** Story 13.2: Deploy is reading the project's environments before its sheet opens (a spinner, no second click). */
  deployPending?: boolean;
  /** The account menu (AccountMenu). */
  account: ReactNode;
}

// The tb mark (brand concept 02, docs/brand/mark.svg), platinum on the bar's black. Decorative: the name beside it is the label.
function BrandMark() {
  return (
    <svg data-testid="topbar-brand-mark" aria-hidden="true" focusable="false" viewBox="0 0 96 96" className="size-5 shrink-0">
      <defs>
        <linearGradient id="topbar-brand-pl" gradientUnits="userSpaceOnUse" x1="0" y1="8" x2="0" y2="88">
          <stop offset="0" stopColor="var(--color-platinum-high)" />
          <stop offset=".55" stopColor="var(--color-platinum)" />
          <stop offset="1" stopColor="var(--color-platinum-low)" />
        </linearGradient>
      </defs>
      <path fill="url(#topbar-brand-pl)" d="M12 18h16v20h16v3h10v8H44v3H28v18a4 4 0 0 0 4 4h8v14H30a18 18 0 0 1-18-18V52H4V38h8Z" />
      <path
        fill="url(#topbar-brand-pl)"
        fillRule="evenodd"
        d="M48 8h18v30h4a24 24 0 0 1 24 24v2a24 24 0 0 1-24 24H48V53h10V37H48Zm18 46v18h4a8 8 0 0 0 8-8v-2a8 8 0 0 0-8-8Z"
      />
    </svg>
  );
}

function Brand() {
  return (
    <span data-testid="topbar-brand" className="flex shrink-0 items-center gap-2">
      <BrandMark />
      <span className="type-label whitespace-nowrap text-text-primary">tangebricks</span>
    </span>
  );
}

export function TopBar({ projectSwitcher, environment, onOpenSearch, onDeploy, deployDisabledReason, deployPending = false, account }: TopBarProps) {
  return (
    <header data-testid="studio-topbar" className="relative z-40 flex h-topbar-height w-full shrink-0 items-center gap-3 border-b border-border-1 bar px-4">
      <Brand />
      <div className="flex min-w-0 shrink items-center gap-2">
        {projectSwitcher}
        {environment}
      </div>
      <div className="flex min-w-search-min flex-1 justify-end">
        <PaletteTrigger data-testid="topbar-search" onClick={onOpenSearch} />
      </div>
      {/* One tree whether or not it is disabled, so a focused Deploy is never remounted. */}
      <Button
        variant="primary"
        data-testid="deploy-button"
        onClick={onDeploy}
        loading={deployPending}
        disabled={Boolean(deployDisabledReason)}
        disabledReason={deployDisabledReason ?? ""}
        className="min-w-0 shrink-0"
      >
        Deploy
      </Button>
      {account}
    </header>
  );
}
