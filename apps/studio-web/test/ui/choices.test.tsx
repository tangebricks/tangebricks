// Story 7.4: Checkbox, Switch, Radio group and Slider (component-specs 4). Keyboard use, disabled with its reason, and
// the slider and its number field staying equal and clamped.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Checkbox } from "../../src/ui/checkbox.tsx";
import { RadioGroup } from "../../src/ui/radio-group.tsx";
import { Slider } from "../../src/ui/slider.tsx";
import { Switch } from "../../src/ui/switch.tsx";

afterEach(cleanup);

const describedText = (el: HTMLElement) =>
  (el.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .filter(Boolean)
    .map((id) => document.getElementById(id)?.textContent)
    .join(" | ");

describe("Checkbox", () => {
  it("toggles with Space and a click on its label", async () => {
    const user = userEvent.setup();
    const onCheckedChange = vi.fn();
    render(<Checkbox label="Include archived rows" onCheckedChange={onCheckedChange} />);
    const box = screen.getByRole("checkbox", { name: "Include archived rows" });
    expect(box.getAttribute("aria-checked")).toBe("false");
    await user.tab();
    expect(document.activeElement).toBe(box);
    await user.keyboard(" ");
    expect(box.getAttribute("aria-checked")).toBe("true");
    await user.click(screen.getByText("Include archived rows"));
    expect(box.getAttribute("aria-checked")).toBe("false");
    expect(onCheckedChange.mock.calls.map((c) => c[0])).toEqual([true, false]);
    expect(box.className).toContain("focus-visible:focus-ring");
  });

  it("shows a mixed state", () => {
    render(<Checkbox label="Select all 12 changes" indeterminate />);
    expect(screen.getByRole("checkbox", { name: "Select all 12 changes" }).getAttribute("aria-checked")).toBe("mixed");
  });

  it("disabled with reason: does not toggle, the reason is visible and is its description", async () => {
    const user = userEvent.setup();
    render(<Checkbox label="Delete the data too" disabledReason="This table has no data yet." />);
    const box = screen.getByRole("checkbox", { name: "Delete the data too" });
    await user.click(box);
    expect(box.getAttribute("aria-checked")).toBe("false");
    expect(describedText(box)).toBe("This table has no data yet.");
    expect(screen.getByText("This table has no data yet.")).toBeTruthy();
  });
});

describe("Switch", () => {
  it("flips with Space and Enter", async () => {
    const user = userEvent.setup();
    render(<Switch label="Send run alerts" />);
    const toggle = screen.getByRole("switch", { name: "Send run alerts" });
    await user.tab();
    await user.keyboard(" ");
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await user.keyboard("{Enter}");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
  });

  it("disabled with reason: does not flip and says why", async () => {
    const user = userEvent.setup();
    render(<Switch label="Public API" defaultChecked disabledReason="Turn on the API brick first." />);
    const toggle = screen.getByRole("switch", { name: "Public API" });
    await user.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(describedText(toggle)).toBe("Turn on the API brick first.");
  });
});

describe("RadioGroup", () => {
  const options = [
    { value: "eu", label: "EU" },
    { value: "us", label: "US" },
    { value: "apac", label: "APAC", disabledReason: "Not on your plan." },
  ];

  it("is one tab stop, labelled by its question; arrows move and choose, skipping a disabled option", async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    render(
      <>
        <RadioGroup label="Region" options={options} defaultValue="eu" onValueChange={onValueChange} />
        <button type="button">After</button>
      </>,
    );
    expect(screen.getByRole("radiogroup", { name: "Region" })).toBeTruthy();
    const eu = screen.getByRole("radio", { name: "EU" });
    const us = screen.getByRole("radio", { name: "US" });
    await user.tab();
    expect(document.activeElement).toBe(eu);
    await user.keyboard("{ArrowDown}");
    await waitFor(() => expect(us.getAttribute("aria-checked")).toBe("true"));
    expect(document.activeElement).toBe(us);
    expect(onValueChange).toHaveBeenCalledWith("us");
    // APAC is disabled: the arrow wraps past it.
    await user.keyboard("{ArrowDown}");
    await waitFor(() => expect(eu.getAttribute("aria-checked")).toBe("true"));
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "After" }));
    expect(describedText(screen.getByRole("radio", { name: "APAC" }))).toBe("Not on your plan.");
  });

  it("a disabled group says why on the group and on each radio", () => {
    render(
      <RadioGroup label="Billing period" defaultValue="monthly" disabledReason="Billing is managed by your organisation." options={options.slice(0, 2)} />,
    );
    for (const radio of screen.getAllByRole("radio")) {
      expect(radio.hasAttribute("disabled") || radio.getAttribute("aria-disabled") === "true").toBe(true);
      expect(describedText(radio)).toContain("Billing is managed by your organisation.");
    }
  });
});

describe("Slider", () => {
  const getParts = () => ({
    thumb: screen.getByRole("slider", { name: "Retry delay, seconds" }) as HTMLInputElement,
    number: screen.getByRole("textbox", { name: "Retry delay, seconds" }) as HTMLInputElement,
  });

  it("shows min, max and default, and pairs a number field with the slider", () => {
    render(<Slider label="Retry delay, seconds" min={0} max={120} defaultValue={30} />);
    const { thumb, number } = getParts();
    expect(thumb.getAttribute("aria-valuenow") ?? thumb.value).toBe("30");
    expect(number.value).toBe("30");
    expect(screen.getByText("Min 0")).toBeTruthy();
    expect(screen.getByText("Max 120")).toBeTruthy();
    expect(screen.getByText("Default 30")).toBeTruthy();
    expect(describedText(thumb)).toContain("Min 0");
  });

  it("arrow keys move both, Home and End go to the ends", async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    render(<Slider label="Retry delay, seconds" min={0} max={120} defaultValue={30} onValueChange={onValueChange} />);
    const { thumb, number } = getParts();
    thumb.focus();
    await user.keyboard("{ArrowRight}");
    await waitFor(() => expect(number.value).toBe("31"));
    await user.keyboard("{End}");
    await waitFor(() => expect(number.value).toBe("120"));
    await user.keyboard("{ArrowRight}");
    expect(number.value).toBe("120");
    await user.keyboard("{Home}");
    await waitFor(() => expect(number.value).toBe("0"));
    expect(onValueChange).toHaveBeenLastCalledWith(0);
  });

  it("a typed number moves the slider and is clamped to min and max", async () => {
    const user = userEvent.setup();
    render(<Slider label="Retry delay, seconds" min={0} max={120} defaultValue={30} />);
    const { thumb, number } = getParts();
    await user.clear(number);
    await user.type(number, "45");
    await user.tab();
    await waitFor(() => expect(thumb.getAttribute("aria-valuenow") ?? thumb.value).toBe("45"));
    expect(number.value).toBe("45");

    await user.clear(number);
    await user.type(number, "500");
    fireEvent.blur(number);
    await waitFor(() => expect(number.value).toBe("120"));
    expect(thumb.getAttribute("aria-valuenow") ?? thumb.value).toBe("120");
  });

  it("disabled with reason: both parts are disabled and say why", () => {
    render(<Slider label="Retry delay, seconds" min={1} max={20} defaultValue={4} disabledReason="Fixed at 4 on the free plan." />);
    const { thumb, number } = getParts();
    expect(thumb.disabled).toBe(true);
    expect(number.disabled).toBe(true);
    expect(describedText(number)).toContain("Fixed at 4 on the free plan.");
  });
});

// The error state: each choice control holds its error until focus leaves it or the form is submitted, then shows it
// under the control, describes the control with it and marks the control invalid.
describe("error state", () => {
  const cases: Array<{ name: string; error: string; ui: (error: string) => React.ReactNode; control: () => HTMLElement }> = [
    {
      name: "Checkbox",
      error: "Tick this to confirm the delete.",
      ui: (error) => <Checkbox label="I understand" error={error} />,
      control: () => screen.getByRole("checkbox", { name: "I understand" }),
    },
    {
      name: "Switch",
      error: "Live sync needs a webhook URL.",
      ui: (error) => <Switch label="Live sync" error={error} />,
      control: () => screen.getByRole("switch", { name: "Live sync" }),
    },
    {
      name: "RadioGroup",
      error: "Choose what happens when a run fails.",
      ui: (error) => (
        <RadioGroup
          label="When a run fails"
          error={error}
          options={[
            { value: "retry", label: "Retry it" },
            { value: "stop", label: "Stop" },
          ]}
        />
      ),
      control: () => screen.getByRole("radiogroup", { name: "When a run fails" }),
    },
    {
      name: "Slider",
      error: "Use 1 or more.",
      ui: (error) => <Slider label="Timeout" min={0} max={60} defaultValue={0} error={error} />,
      control: () => screen.getByRole("slider", { name: "Timeout" }),
    },
  ];

  it.each(cases)("$name: shows its error after focus leaves it, not before", async ({ error, ui, control }) => {
    const user = userEvent.setup();
    render(
      <form>
        {ui(error)}
        <button type="button">After</button>
      </form>,
    );
    expect(screen.queryByText(error)).toBeNull();
    expect(control().getAttribute("aria-invalid")).toBeNull();
    const focusable = control().getAttribute("role") === "radiogroup" ? screen.getAllByRole("radio")[0]! : control();
    focusable.focus();
    expect(screen.queryByText(error)).toBeNull();
    await user.click(screen.getByRole("button", { name: "After" }));
    await waitFor(() => expect(screen.getByText(error)).toBeTruthy());
    expect(control().getAttribute("aria-invalid")).toBe("true");
    expect(describedText(control())).toContain(error);
  });

  it.each(cases)("$name: a submit shows the error, a reset hides it, and showError shows it at once", ({ error, ui, control }) => {
    const { unmount } = render(<form>{ui(error)}</form>);
    const form = document.querySelector("form")!;
    fireEvent.submit(form);
    expect(screen.getByText(error)).toBeTruthy();
    expect(control().getAttribute("aria-invalid")).toBe("true");
    fireEvent.reset(form);
    expect(screen.queryByText(error)).toBeNull();
    unmount();
    const shown = ui(error) as React.ReactElement<{ showError?: boolean }>;
    render({ ...shown, props: { ...shown.props, showError: true } });
    expect(screen.getByText(error)).toBeTruthy();
    expect(control().getAttribute("aria-invalid")).toBe("true");
  });
});
