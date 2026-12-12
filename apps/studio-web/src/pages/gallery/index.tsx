import {
  CaretDownIcon,
  CheckIcon,
  ClockCounterClockwiseIcon,
  CubeIcon,
  DatabaseIcon,
  FlowArrowIcon,
  GearSixIcon,
  InfoIcon,
  KeyIcon,
  LightningIcon,
  MagnifyingGlassIcon,
  PlusIcon,
  RobotIcon,
  RocketLaunchIcon,
  TableIcon,
  TrayIcon,
  WarningIcon,
  XIcon,
} from "@phosphor-icons/react";
import type { Icon } from "@phosphor-icons/react";
import { BricksGallery } from "./bricks.tsx";
import { DeploysGallery } from "./deploys.tsx";
import { MonitorGallery } from "./monitor.tsx";
import { AgentsGallery } from "./agents.tsx";
import { CanvasGallery } from "./canvas.tsx";
import { ControlsGallery } from "./controls.tsx";
import { DataGallery } from "./data.tsx";
import { DisplayGallery } from "./display.tsx";
import { OverlaysGallery } from "./overlays.tsx";
import { ShellGallery } from "./shell.tsx";

// The dev-only design gallery (AD-5, story 7.3): the type ramp, the icon set, every elevation level and the platinum
// material, each labelled with its token name and drawn only with token utilities. The route loads this file lazily and
// only in dev, so a production build carries none of it. From 7.4 it also shows the form controls and popups in src/ui,
// each in every state (controls.tsx), from 7.5 the display components (display.tsx), from 7.6 the overlays
// (overlays.tsx), and from 7.7 the top bar and the environment switcher (shell.tsx).

// Class names are written out in full so Tailwind finds them in this file.
const TYPE_RAMP = [
  { role: "display", className: "type-display", sample: "Your backend, approved" },
  { role: "h1", className: "type-h1", sample: "Review the suggested change" },
  { role: "h2", className: "type-h2", sample: "Changes not live" },
  { role: "lead", className: "type-lead", sample: "Three steps run when an invoice arrives." },
  { role: "body", className: "type-body", sample: "The agent proposed a new data table. Nothing changes until you accept it." },
  { role: "label", className: "type-label", sample: "Accept 3 changes" },
  { role: "caption", className: "type-caption", sample: "Updated 5 min ago by the coding agent" },
  { role: "micro", className: "type-micro", sample: "Preview" },
  { role: "mono", className: "type-mono", sample: "rev_0042 · prop_8f3a2c" },
  { role: "mono-stat", className: "type-mono-stat", sample: "1,284" },
] as const;

const ICONS: Array<{ name: string; icon: Icon }> = [
  { name: "Cube", icon: CubeIcon },
  { name: "Table", icon: TableIcon },
  { name: "FlowArrow", icon: FlowArrowIcon },
  { name: "Lightning", icon: LightningIcon },
  { name: "Robot", icon: RobotIcon },
  { name: "RocketLaunch", icon: RocketLaunchIcon },
  { name: "Database", icon: DatabaseIcon },
  { name: "Key", icon: KeyIcon },
  { name: "Tray", icon: TrayIcon },
  { name: "ClockCounterClockwise", icon: ClockCounterClockwiseIcon },
  { name: "MagnifyingGlass", icon: MagnifyingGlassIcon },
  { name: "GearSix", icon: GearSixIcon },
  { name: "Plus", icon: PlusIcon },
  { name: "Check", icon: CheckIcon },
  { name: "X", icon: XIcon },
  { name: "CaretDown", icon: CaretDownIcon },
  { name: "Warning", icon: WarningIcon },
  { name: "Info", icon: InfoIcon },
];

const ELEVATION = [
  { level: "sunk", className: "elev-sunk", use: "Inputs, wells, rails, code" },
  { level: "1", className: "elev-1", use: "Panels and cards" },
  { level: "2", className: "elev-2", use: "Active nav, step cards" },
  { level: "3", className: "elev-3", use: "Popovers and toasts" },
  { level: "4", className: "elev-4", use: "Sheets and dialogs" },
] as const;

export function Gallery() {
  return (
    <main data-testid="gallery" className="min-h-screen bg-surface-0 px-10 py-9 text-text-primary">
      <div className="mx-auto max-w-page-max">
        <h1 className="type-h1">Design gallery</h1>
        <p className="mt-2 type-body text-text-secondary">Every sample is drawn from src/design/tokens.json. Dev builds only.</p>

        <section aria-labelledby="gallery-type-heading" className="mt-10">
          <h2 id="gallery-type-heading" className="type-h2">
            Type ramp
          </h2>
          <ul className="mt-4 flex flex-col gap-4">
            {TYPE_RAMP.map(({ role, className, sample }) => (
              <li key={role} className="flex items-baseline gap-6">
                <span className="w-sidebar-width shrink-0 type-mono text-text-muted">{className}</span>
                <span data-testid={`gallery-type-${role}`} className={className}>
                  {sample}
                </span>
              </li>
            ))}
          </ul>
        </section>

        <section aria-labelledby="gallery-icons-heading" className="mt-10">
          <h2 id="gallery-icons-heading" className="type-h2">
            Icons
          </h2>
          <p className="mt-1 type-caption text-text-secondary">Phosphor, regular weight, 20px.</p>
          <ul data-testid="gallery-icons" className="mt-4 grid grid-cols-6 gap-3">
            {ICONS.map(({ name, icon: IconComponent }) => (
              <li key={name} className="flex items-center gap-3 rounded-md p-3 elev-1">
                <IconComponent size={20} aria-hidden="true" className="shrink-0 text-text-primary" />
                <span title={name} className="truncate type-caption text-text-secondary">
                  {name}
                </span>
              </li>
            ))}
          </ul>
        </section>

        <section aria-labelledby="gallery-elevation-heading" className="mt-10">
          <h2 id="gallery-elevation-heading" className="type-h2">
            Elevation
          </h2>
          <ul className="mt-4 grid grid-cols-5 gap-6">
            {ELEVATION.map(({ level, className, use }) => (
              <li key={level} data-testid={`gallery-elev-${level}`} className={`flex flex-col gap-1 rounded-md p-4 ${className}`}>
                <span className="type-mono text-text-primary">{className}</span>
                <span className="type-caption text-text-secondary">{use}</span>
              </li>
            ))}
          </ul>
        </section>

        <section aria-labelledby="gallery-material-heading" className="mt-10">
          <h2 id="gallery-material-heading" className="type-h2">
            Material
          </h2>
          <div className="mt-4 flex items-center gap-6">
            <div data-testid="gallery-platinum" className="flex h-control-height items-center rounded px-4 platinum">
              <span className="type-label text-on-platinum">platinum</span>
            </div>
            <span className="type-caption text-text-secondary">Only on actions and checked states.</span>
          </div>
        </section>

        <ControlsGallery />
        <DisplayGallery />
        <OverlaysGallery />
        <ShellGallery />
        <CanvasGallery />
        <BricksGallery />
        <DataGallery />
        <DeploysGallery />
        <MonitorGallery />
        <AgentsGallery />
      </div>
    </main>
  );
}
