import { act, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Collapse, StepView } from "@/components/bookslot/motion";
import { resolveDark, themePreference } from "@/lib/theme";

describe("Appearance preference", () => {
  it("uses the device setting for absent or invalid saved preferences", () => {
    expect(themePreference(null)).toBe("system");
    expect(themePreference("invalid")).toBe("system");
    expect(resolveDark("system", true)).toBe(true);
    expect(resolveDark("system", false)).toBe(false);
  });
  it("preserves explicit choices regardless of the device setting", () => {
    expect(resolveDark(themePreference("light"), true)).toBe(false);
    expect(resolveDark(themePreference("dark"), false)).toBe(true);
  });
});

describe("Collapse accessibility", () => {
  it("removes closing content from interaction immediately and survives reopening", () => {
    vi.useFakeTimers();
    try {
      const view = render(
        <Collapse open>
          <button>Action</button>
        </Collapse>,
      );
      view.rerender(
        <Collapse open={false}>
          <button>Action</button>
        </Collapse>,
      );
      expect(screen.getByText("Action").closest(".fold")).toHaveAttribute("inert");
      expect(screen.queryByRole("button")).toBeNull();
      view.rerender(
        <Collapse open>
          <button>Action</button>
        </Collapse>,
      );
      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(screen.getByRole("button")).toBeVisible();
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Step transitions", () => {
  it("focuses the new heading without scrolling when it is already visible", () => {
    const bounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      top: 100,
      bottom: 140,
      left: 0,
      right: 300,
      width: 300,
      height: 40,
      x: 0,
      y: 100,
      toJSON: () => ({}),
    });
    const scroll = vi.fn();
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scroll;
    try {
      const view = render(
        <StepView id="one" index={0} manageFocus>
          <h2>First step</h2>
        </StepView>,
      );
      expect(screen.getByRole("heading")).not.toHaveFocus();
      view.rerender(
        <StepView id="two" index={1} manageFocus>
          <h2>Next step</h2>
        </StepView>,
      );
      expect(screen.getByRole("heading")).toHaveFocus();
      expect(scroll).not.toHaveBeenCalled();
      view.unmount();
    } finally {
      bounds.mockRestore();
      HTMLElement.prototype.scrollIntoView = original;
    }
  });
  it("scrolls an offscreen heading into view and leaves previews alone", () => {
    const bounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      top: -200,
      bottom: -160,
      left: 0,
      right: 300,
      width: 300,
      height: 40,
      x: 0,
      y: -200,
      toJSON: () => ({}),
    });
    const scroll = vi.fn();
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scroll;
    try {
      const view = render(
        <StepView id={0} index={0} manageFocus>
          <h2>First</h2>
        </StepView>,
      );
      view.rerender(
        <StepView id={1} index={1} manageFocus>
          <h2>Second</h2>
        </StepView>,
      );
      expect(scroll).toHaveBeenCalledWith({ block: "start", behavior: "smooth" });
      scroll.mockClear();
      view.rerender(
        <StepView id={2} index={2}>
          <h2>Preview</h2>
        </StepView>,
      );
      expect(scroll).not.toHaveBeenCalled();
      view.unmount();
    } finally {
      bounds.mockRestore();
      HTMLElement.prototype.scrollIntoView = original;
    }
  });
});
