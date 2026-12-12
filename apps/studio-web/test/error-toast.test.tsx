// Story 13.6 (audit P1-19): a failed action's toast offers Retry only when trying again can help, and stays until it is
// dismissed.
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { StudioApiError } from "../src/api.ts";
import { canRetry, failureToast } from "../src/shell/error-toast.ts";
import { Toaster, dismissToast, toastDuration } from "../src/ui/toast.tsx";

beforeAll(() => {
  Element.prototype.setPointerCapture = function setPointerCapture() {};
  Element.prototype.releasePointerCapture = function releasePointerCapture() {};
  Element.prototype.hasPointerCapture = () => false;
});

afterEach(() => {
  act(() => dismissToast());
  cleanup();
});

const withStatus = (status: number) => Object.assign(new Error("refused"), { status });

describe("canRetry", () => {
  it("offers Retry for a network failure, a 5xx, a timeout, a rate limit or an error with no status", () => {
    expect(canRetry(new TypeError("Failed to fetch"))).toBe(true);
    expect(canRetry(new Error("Failed to load project"))).toBe(true);
    for (const status of [500, 502, 503, 408, 429]) expect(canRetry(withStatus(status))).toBe(true);
  });

  it("offers none for a refusal the server would repeat", () => {
    for (const status of [400, 401, 403, 404, 409, 422]) expect(canRetry(withStatus(status))).toBe(false);
    expect(canRetry(new StudioApiError(403, "FORBIDDEN_ROLE", "no"))).toBe(false);
  });
});

describe("failureToast", () => {
  it("shows the error's copy with Retry when it can help, and stays until dismissed", async () => {
    render(<Toaster />);
    act(() => {
      failureToast(withStatus(503), { retry: vi.fn() });
    });
    expect(await screen.findByRole("button", { name: "Retry" })).toBeDefined();
    expect(toastDuration({ tone: "error" })).toBe(Number.POSITIVE_INFINITY);
  });

  it("shows no Retry for a refusal", async () => {
    render(<Toaster />);
    act(() => {
      failureToast(Object.assign(new Error("x"), { status: 403, code: "FORBIDDEN_ROLE" }), { retry: vi.fn(), message: "Couldn't remove Asha" });
    });
    expect(await screen.findByText("Couldn't remove Asha")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });
});
