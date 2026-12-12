import type { ReactNode } from "react";
import { Button } from "../ui/button.tsx";
import { PaletteTrigger } from "../ui/command-palette.tsx";
import { BrandMark } from "../components/brand-mark.tsx";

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

function Brand() {
  return (
    <span data-testid="topbar-brand" className="flex shrink-0 items-center gap-2">
      <BrandMark data-testid="topbar-brand-mark" />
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
