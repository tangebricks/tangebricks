import {
  ArrowClockwiseIcon,
  CheckIcon,
  CopyIcon,
  DotsThreeIcon,
  GearSixIcon,
  LightningIcon,
  MagnifyingGlassIcon,
  PencilSimpleIcon,
  PlusIcon,
  RocketLaunchIcon,
  TableIcon,
  TrashIcon,
} from "@phosphor-icons/react";
import { useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { Button } from "../../ui/button.tsx";
import { Checkbox } from "../../ui/checkbox.tsx";
import { Combobox } from "../../ui/combobox.tsx";
import { ExpressionField } from "../../ui/expression-field.tsx";
import type { UpstreamStep } from "../../ui/expression-field.tsx";
import { Field } from "../../ui/field.tsx";
import { Input } from "../../ui/input.tsx";
import { ExternalLink, Link } from "../../ui/link.tsx";
import { Menu } from "../../ui/menu.tsx";
import { Popover } from "../../ui/popover.tsx";
import { RadioGroup } from "../../ui/radio-group.tsx";
import { SecretField } from "../../ui/secret-field.tsx";
import { Select } from "../../ui/select.tsx";
import { Slider } from "../../ui/slider.tsx";
import { Switch } from "../../ui/switch.tsx";
import { Textarea } from "../../ui/textarea.tsx";
import { Tooltip, TooltipProvider } from "../../ui/tooltip.tsx";

// The form controls and popups of story 7.4, each in every state its spec names. Every cell carries
// `data-testid="gallery-state-<control>-<state>"`, which e2e/gallery.spec.ts checks against its list of states.

const ENVIRONMENTS = [
  { value: "preview", label: "Preview" },
  { value: "production", label: "Production" },
  { value: "sandbox", label: "Sandbox" },
];

const LONG_OPTION = { value: "long", label: "Invoices received from the billing provider's webhook, last 30 days" };

const TABLES = [
  { value: "invoices", label: "invoices" },
  { value: "customers", label: "customers" },
  { value: "payments", label: "payments" },
  { value: "refunds", label: "refunds" },
  { value: "subscriptions", label: "subscriptions" },
];

const UPSTREAM: UpstreamStep[] = [
  {
    id: "trigger",
    label: "Webhook received",
    icon: LightningIcon,
    fields: [
      { path: "steps.trigger.body.email", label: "email" },
      { path: "steps.trigger.body.amount", label: "amount" },
    ],
  },
  {
    id: "lookup",
    label: "Find customer",
    icon: TableIcon,
    fields: [
      { path: "steps.lookup.row.name", label: "name" },
      { path: "steps.lookup.row.plan", label: "plan" },
    ],
  },
];

const HANDLES = ["sec_stripe_live", "sec_sendgrid", "api_key_legacy"];

function State({ control, state, label, children }: { control: string; state: string; label: string; children: ReactNode }) {
  return (
    <div data-testid={`gallery-state-${control}-${state}`} className="flex min-w-0 flex-col items-start gap-2">
      <span className="type-caption text-text-muted">{label}</span>
      {children}
    </div>
  );
}

function Group({ id, title, note, children }: { id: string; title: string; note: string; children: ReactNode }) {
  return (
    <section aria-labelledby={`gallery-${id}-heading`} data-testid={`gallery-control-${id}`} className="mt-10">
      <h2 id={`gallery-${id}-heading`} className="type-h2">
        {title}
      </h2>
      <p className="mt-1 type-caption text-text-secondary">{note}</p>
      <div className="mt-4 grid grid-cols-3 gap-6 rounded-md p-6 elev-1">{children}</div>
    </section>
  );
}

function LoadingDemo() {
  const [loading, setLoading] = useState(false);
  return (
    <Button
      icon={ArrowClockwiseIcon}
      loading={loading}
      onClick={() => {
        setLoading(true);
        setTimeout(() => setLoading(false), 1500);
      }}
    >
      Run test again
    </Button>
  );
}

function ErrorTimingDemo() {
  const [name, setName] = useState("");
  const [saved, setSaved] = useState(false);
  const error = name.trim() === "" ? "Give the table a name, such as invoices." : /^[a-z_]+$/.test(name) ? null : "Use lowercase letters and underscores only.";
  return (
    <form
      noValidate
      className="flex w-full flex-col items-start gap-3"
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        setSaved(error === null);
      }}
    >
      <Field label="Table name" helper="Lowercase letters and underscores." error={error} className="w-full">
        <Input mono value={name} onChange={(event) => setName(event.target.value)} />
      </Field>
      <Button type="submit">Save table</Button>
      {saved ? <p className="type-caption text-text-secondary">Saved.</p> : null}
    </form>
  );
}

export function ControlsGallery() {
  const [slider, setSlider] = useState(30);
  return (
    <TooltipProvider>
      <Group id="button" title="Button" note="Primary at most once per region. 32px, or 28px in dense toolbars. Disabled always says why.">
        <State control="button" state="primary" label="Primary">
          <Button variant="primary" icon={RocketLaunchIcon}>
            Deploy
          </Button>
        </State>
        <State control="button" state="secondary" label="Secondary">
          <Button icon={PlusIcon}>Add step</Button>
        </State>
        <State control="button" state="ghost" label="Ghost">
          <Button variant="ghost" icon={PencilSimpleIcon}>
            Rename
          </Button>
        </State>
        <State control="button" state="danger" label="Danger, the final confirm">
          <Button variant="danger" icon={TrashIcon}>
            Delete invoices table
          </Button>
        </State>
        <State control="button" state="icon-only" label="Icon-only, 32px and 28px">
          <span className="flex items-center gap-2">
            <Button iconOnly icon={GearSixIcon} aria-label="Project settings" />
            <Button iconOnly size="dense" variant="ghost" icon={CopyIcon} aria-label="Copy the revision id" />
          </span>
        </State>
        <State control="button" state="dense" label="Dense, 28px">
          <Button size="dense" icon={PlusIcon} kbd="Ctrl+K">
            Add step
          </Button>
        </State>
        <State control="button" state="loading" label="Loading, label and width kept">
          <span className="flex items-center gap-2">
            <Button loading icon={ArrowClockwiseIcon}>
              Run test again
            </Button>
            <Button variant="primary" icon={CheckIcon} loading>
              Accept 3 changes
            </Button>
          </span>
        </State>
        <State control="button" state="loading-demo" label="Loading on click">
          <LoadingDemo />
        </State>
        <State control="button" state="disabled-primary" label="Disabled main action, reason beside it">
          <Button variant="primary" icon={RocketLaunchIcon} disabled disabledReason="Add a Stripe key to deploy">
            Deploy
          </Button>
        </State>
        <State control="button" state="disabled" label="Disabled, reason in the tooltip">
          <span className="flex items-center gap-2">
            <Button icon={PlusIcon} disabled disabledReason="Viewers can't add steps">
              Add step
            </Button>
            <Button variant="ghost" iconOnly icon={TrashIcon} aria-label="Delete step" disabled disabledReason="The trigger step can't be deleted" />
          </span>
        </State>
        <State control="button" state="disabled-danger" label="Disabled danger">
          <Button variant="danger" disabled disabledReason="Type the table name to confirm">
            Delete invoices table
          </Button>
        </State>
        <State control="button" state="long-label" label="Long label: one line, full text in a tooltip">
          <Button icon={TableIcon} className="w-sidebar-width">
            Open the invoices received from the billing provider
          </Button>
        </State>
      </Group>

      <Group id="link" title="Link" note="Inline text, underlined on hover. Leaving Studio shows an icon and opens a new tab.">
        <State control="link" state="internal" label="Internal">
          <Link to="/_gallery">Open the design gallery</Link>
        </State>
        <State control="link" state="external" label="External">
          <ExternalLink href="https://developers.cloudflare.com/workers/">Cloudflare Workers docs</ExternalLink>
        </State>
        <State control="link" state="in-text" label="In running text">
          <p className="type-body text-text-secondary">
            Nothing changes until you accept it. <Link to="/_gallery">View all changes</Link>
          </p>
        </State>
      </Group>

      <Group id="input" title="Input" note="Label above, a sunk 32px well, helper text, and an error after blur or submit.">
        <State control="input" state="default" label="Default">
          <Field label="Workflow name" className="w-full">
            <Input placeholder="Invoice billing" />
          </Field>
        </State>
        <State control="input" state="helper" label="With helper text">
          <Field label="Webhook path" helper="Studio adds this to your app's URL." className="w-full">
            <Input mono defaultValue="/hooks/stripe" />
          </Field>
        </State>
        <State control="input" state="error" label="Error">
          <Field label="Retry limit" error="Use a whole number from 0 to 10." showError className="w-full">
            <Input defaultValue="twelve" />
          </Field>
        </State>
        <State control="input" state="disabled" label="Disabled, with reason">
          <Field label="Project id" disabledReason="Set when the project was created; it can't change." className="w-full">
            <Input mono defaultValue="prj_8f3a2c" />
          </Field>
        </State>
        <State control="input" state="search" label="Search, dense">
          <Field label="Find a step" className="w-full">
            <Input size="dense" icon={MagnifyingGlassIcon} placeholder="Search steps" />
          </Field>
        </State>
        <State control="input" state="long-value" label="Long value, one line">
          <Field label="Callback URL" className="w-full">
            <Input mono defaultValue="https://billing.example.com/api/v2/webhooks/invoices/received?source=stripe&retry=true" />
          </Field>
        </State>
        <State control="input" state="error-timing" label="Error waits for blur or submit">
          <ErrorTimingDemo />
        </State>
      </Group>

      <Group id="textarea" title="Textarea" note="The input's well for text over several lines.">
        <State control="textarea" state="default" label="Default">
          <Field label="Description" helper="One or two sentences." className="w-full">
            <Textarea placeholder="What this workflow does" />
          </Field>
        </State>
        <State control="textarea" state="error" label="Error">
          <Field label="SQL filter" error="Close the quote after 'paid'." showError className="w-full">
            <Textarea mono defaultValue="status = 'paid" />
          </Field>
        </State>
        <State control="textarea" state="disabled" label="Disabled, with reason">
          <Field label="Notes" disabledReason="Only owners can edit notes." className="w-full">
            <Textarea defaultValue="Shared with the billing team." />
          </Field>
        </State>
      </Group>

      <Group id="select" title="Select" note="Opens with Enter, Space or the arrows; Esc closes and returns focus.">
        <State control="select" state="default" label="Placeholder">
          <Field label="Environment" className="w-full">
            <Select options={ENVIRONMENTS} placeholder="Choose an environment" />
          </Field>
        </State>
        <State control="select" state="chosen" label="Chosen">
          <Field label="Environment" className="w-full">
            <Select options={ENVIRONMENTS} defaultValue="preview" />
          </Field>
        </State>
        <State control="select" state="long-value" label="Long value: ellipsis and tooltip">
          <Field label="Source" className="w-full">
            <Select options={[...ENVIRONMENTS, LONG_OPTION]} defaultValue="long" />
          </Field>
        </State>
        <State control="select" state="error" label="Error">
          <Field label="Environment" error="Choose where this deploy goes." showError className="w-full">
            <Select options={ENVIRONMENTS} placeholder="Choose an environment" />
          </Field>
        </State>
        <State control="select" state="disabled" label="Disabled, with reason">
          <Field label="Environment" disabledReason="Production is locked while a deploy runs." className="w-full">
            <Select options={ENVIRONMENTS} defaultValue="production" />
          </Field>
        </State>
        <State control="select" state="loading" label="Loading options">
          <Field label="Environment" className="w-full">
            <Select options={[]} loading placeholder="Loading environments" />
          </Field>
        </State>
        <State control="select" state="dense" label="Dense">
          <Field label="Rows per page" className="w-full">
            <Select
              size="dense"
              options={[
                { value: "25", label: "25" },
                { value: "50", label: "50" },
              ]}
              defaultValue="25"
            />
          </Field>
        </State>
      </Group>

      <Group id="combobox" title="Combobox" note="Type to filter; arrows move, Enter picks, Esc closes.">
        <State control="combobox" state="default" label="Default">
          <Field label="Data table" className="w-full">
            <Combobox options={TABLES} placeholder="Search tables" />
          </Field>
        </State>
        <State control="combobox" state="chosen" label="Chosen">
          <Field label="Data table" className="w-full">
            <Combobox options={TABLES} defaultValue="invoices" />
          </Field>
        </State>
        <State control="combobox" state="error" label="Error">
          <Field label="Data table" error="Choose a table this step can read." showError className="w-full">
            <Combobox options={TABLES} placeholder="Search tables" />
          </Field>
        </State>
        <State control="combobox" state="disabled" label="Disabled, with reason">
          <Field label="Data table" disabledReason="Turn on the Data brick to pick a table." className="w-full">
            <Combobox options={TABLES} placeholder="Search tables" />
          </Field>
        </State>
        <State control="combobox" state="loading" label="Loading options">
          <Field label="Data table" className="w-full">
            <Combobox options={[]} loading placeholder="Loading tables" />
          </Field>
        </State>
      </Group>

      <Group id="expression" title="Expression field" note="Data from earlier steps shows as pills; the raw view shows the text.">
        <State control="expression" state="pills" label="Pills">
          <Field label="Send to" helper="An email address, or data from an earlier step." className="w-full">
            <ExpressionField upstream={UPSTREAM} defaultValue="{{steps.trigger.body.email}}" />
          </Field>
        </State>
        <State control="expression" state="mixed" label="Text and pills">
          <Field label="Subject" className="w-full">
            <ExpressionField upstream={UPSTREAM} defaultValue="Invoice for {{steps.lookup.row.name}} on {{steps.lookup.row.plan}}" />
          </Field>
        </State>
        <State control="expression" state="raw" label="Raw text">
          <Field label="Subject" className="w-full">
            <ExpressionField upstream={UPSTREAM} defaultRaw defaultValue="Invoice for {{steps.lookup.row.name}}" />
          </Field>
        </State>
        <State control="expression" state="error" label="Error">
          <Field label="Amount" error="Pick a number field, such as amount." showError className="w-full">
            <ExpressionField upstream={UPSTREAM} defaultValue="{{steps.trigger.body.email}}" />
          </Field>
        </State>
        <State control="expression" state="disabled" label="Disabled, with reason">
          <Field label="Send to" disabledReason="Connect an email provider to edit this." className="w-full">
            <ExpressionField upstream={UPSTREAM} defaultValue="{{steps.trigger.body.email}}" />
          </Field>
        </State>
        <State control="expression" state="loading" label="Loading upstream fields">
          <Field label="Send to" className="w-full">
            <ExpressionField upstream={[]} loading defaultValue="{{steps.trigger.body.email}}" />
          </Field>
        </State>
      </Group>

      <Group id="secret" title="Secret field" note="A saved secret by its sec_ handle, or a new masked value.">
        <State control="secret" state="saved" label="Use a saved secret">
          <SecretField label="Stripe key" handles={HANDLES} className="w-full" />
        </State>
        <State control="secret" state="new" label="Add new">
          <SecretField label="Stripe key" handles={HANDLES} defaultValue={{ kind: "new", value: "example-only-not-a-key" }} className="w-full" />
        </State>
        <State control="secret" state="none-saved" label="No saved secrets">
          <SecretField label="SendGrid key" handles={[]} className="w-full" />
        </State>
        <State control="secret" state="error" label="Error">
          <SecretField label="Stripe key" handles={HANDLES} error="Choose a saved secret or add a new one." showError className="w-full" />
        </State>
        <State control="secret" state="disabled" label="Disabled, with reason">
          <SecretField label="Stripe key" handles={HANDLES} disabledReason="Only owners can change secrets." className="w-full" />
        </State>
        <State control="secret" state="loading" label="Loading saved secrets">
          <SecretField label="Stripe key" handles={[]} loading className="w-full" />
        </State>
      </Group>

      <Group id="checkbox" title="Checkbox" note="Selection in a form or list. Off is sunk, checked is platinum.">
        <State control="checkbox" state="unchecked" label="Unchecked">
          <Checkbox label="Include archived rows" />
        </State>
        <State control="checkbox" state="checked" label="Checked">
          <Checkbox label="Notify me when it finishes" defaultChecked />
        </State>
        <State control="checkbox" state="indeterminate" label="Some selected">
          <Checkbox label="Select all 12 changes" indeterminate defaultChecked />
        </State>
        <State control="checkbox" state="description" label="With a description">
          <Checkbox label="Retry failed runs" description="Up to 3 times, one minute apart." />
        </State>
        <State control="checkbox" state="disabled" label="Disabled, with reason">
          <Checkbox label="Delete the data too" disabledReason="This table has no data yet." />
        </State>
        <State control="checkbox" state="error" label="Error">
          <Checkbox label="I understand this deletes 1,204 rows" error="Tick this to confirm the delete." showError />
        </State>
      </Group>

      <Group id="switch" title="Switch" note="A setting that applies at once.">
        <State control="switch" state="off" label="Off">
          <Switch label="Send run alerts" />
        </State>
        <State control="switch" state="on" label="On">
          <Switch label="Live sync" defaultChecked />
        </State>
        <State control="switch" state="disabled" label="Disabled, with reason">
          <Switch label="Public API" defaultChecked disabledReason="Turn on the API brick first." />
        </State>
        <State control="switch" state="error" label="Error">
          <Switch label="Live sync" error="Live sync needs a webhook URL. Add one above." showError />
        </State>
      </Group>

      <Group id="radio" title="Radio group" note="One choice, all visible. Arrow keys move and choose.">
        <State control="radio" state="vertical" label="Vertical">
          <RadioGroup
            label="When a run fails"
            defaultValue="retry"
            options={[
              { value: "retry", label: "Retry it", description: "Up to 3 times." },
              { value: "stop", label: "Stop the workflow" },
              { value: "skip", label: "Skip this step" },
            ]}
          />
        </State>
        <State control="radio" state="horizontal" label="Horizontal, one option disabled">
          <RadioGroup
            label="Region"
            orientation="horizontal"
            defaultValue="eu"
            options={[
              { value: "eu", label: "EU" },
              { value: "us", label: "US" },
              { value: "apac", label: "APAC", disabledReason: "Not on your plan." },
            ]}
          />
        </State>
        <State control="radio" state="disabled" label="Disabled, with reason">
          <RadioGroup
            label="Billing period"
            defaultValue="monthly"
            disabledReason="Billing is managed by your organisation."
            options={[
              { value: "monthly", label: "Monthly" },
              { value: "yearly", label: "Yearly" },
            ]}
          />
        </State>
        <State control="radio" state="error" label="Error">
          <RadioGroup
            label="When a run fails"
            error="Choose what happens when a run fails."
            showError
            options={[
              { value: "retry", label: "Retry it" },
              { value: "stop", label: "Stop the workflow" },
            ]}
          />
        </State>
      </Group>

      <Group id="slider" title="Slider" note="Always paired with a number field; shows min, max and default.">
        <State control="slider" state="default" label="Default">
          <Slider label="Retry delay, seconds" min={0} max={120} defaultValue={30} value={slider} onValueChange={setSlider} className="w-full" />
        </State>
        <State control="slider" state="step" label="With a step">
          <Slider label="Batch size" min={10} max={500} step={10} defaultValue={100} className="w-full" />
        </State>
        <State control="slider" state="disabled" label="Disabled, with reason">
          <Slider label="Concurrency" min={1} max={20} defaultValue={4} disabledReason="Fixed at 4 on the free plan." className="w-full" />
        </State>
        <State control="slider" state="error" label="Error">
          <Slider
            label="Timeout, seconds"
            min={0}
            max={60}
            defaultValue={0}
            error="A timeout of 0 stops every run. Use 1 or more."
            showError
            className="w-full"
          />
        </State>
      </Group>

      <Group id="popup" title="Tooltip, menu and popover" note="Open by keyboard or pointer; Esc closes and focus returns to the trigger.">
        <State control="tooltip" state="default" label="Tooltip">
          <Tooltip content="Copies rev_0042 to the clipboard">
            <Button icon={CopyIcon}>Copy revision</Button>
          </Tooltip>
        </State>
        <State control="menu" state="default" label="Menu">
          <Menu
            trigger={<Button iconOnly variant="ghost" icon={DotsThreeIcon} aria-label="More actions for invoices" />}
            items={[
              { label: "Rename", icon: PencilSimpleIcon, kbd: "F2" },
              { label: "Duplicate", icon: CopyIcon, kbd: "Ctrl+D" },
              { label: "Export as CSV", icon: TableIcon, disabledReason: "The table is empty." },
              { separator: true, key: "danger" },
              { label: "Delete table", icon: TrashIcon, danger: true },
            ]}
          />
        </State>
        <State control="popover" state="default" label="Popover">
          <Popover
            trigger={<Button>Show what changes</Button>}
            title="What this deploy changes"
            description="Two workflows and one data table move from preview to production."
          >
            <Button variant="primary" size="dense">
              Review changes
            </Button>
          </Popover>
        </State>
      </Group>
    </TooltipProvider>
  );
}
