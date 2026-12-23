// Bookslot motion primitives. Every animated behaviour in the app goes through one of these
// (or a CSS rule in src/experience.css), so durations, easing and reduced-motion handling stay consistent.
import {
  Children,
  cloneElement,
  createElement,
  isValidElement,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type HTMLAttributes,
  type ReactElement,
  type ReactNode,
} from "react";

const QUERY = "(prefers-reduced-motion: reduce)";
const useIsoLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;
const cx = (...parts: (string | false | undefined | null)[]) => parts.filter(Boolean).join(" ");

/** True when the visitor asked their device for less motion. */
export function useReducedMotion() {
  return useSyncExternalStore(
    (notify) => {
      const media = window.matchMedia(QUERY);
      media.addEventListener("change", notify);
      return () => media.removeEventListener("change", notify);
    },
    () => window.matchMedia(QUERY).matches,
    () => false,
  );
}

export const prefersReducedMotion = () =>
  typeof window !== "undefined" && window.matchMedia(QUERY).matches;

/** A number that glides from its previous value to the new one. It never restarts from zero. */
export function AnimatedNumber({
  value,
  format = String,
}: {
  value: number;
  format?: (n: number) => string;
}) {
  const reduced = useReducedMotion();
  const [shown, setShown] = useState(value);
  const [moving, setMoving] = useState(false);
  const current = useRef(value);

  useEffect(() => {
    const start = current.current;
    if (start === value) {
      setMoving(false);
      return;
    }
    if (reduced) {
      current.current = value;
      setShown(value);
      setMoving(false);
      return;
    }
    const began = performance.now();
    const duration = Math.min(700, 300 + Math.abs(value - start) * 10);
    let frame = 0;
    setMoving(true);
    const step = (time: number) => {
      const progress = Math.min(1, (time - began) / duration);
      const next = Math.round(start + (value - start) * (1 - Math.pow(1 - progress, 3)));
      current.current = next;
      setShown(next);
      if (progress < 1) frame = requestAnimationFrame(step);
      else setMoving(false);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [value, reduced]);

  return <span className={cx("num", moving && "is-changing")}>{format(shown)}</span>;
}

/** True for a short moment after `value` changes (never on first render). Drives "this just changed" highlights. */
export function useChanged(value: unknown, ms = 900) {
  const [changed, setChanged] = useState(false);
  const previous = useRef(value);
  useEffect(() => {
    if (previous.current === value) return;
    previous.current = value;
    setChanged(true);
    const timer = setTimeout(() => setChanged(false), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return changed;
}

type ListProps = HTMLAttributes<HTMLElement> & {
  as?: string;
  children?: ReactNode;
  exitMs?: number;
};
type Memory = {
  mounted: boolean;
  order: string[];
  nodes: Map<string, ReactElement<{ className?: string }>>;
  leaving: Map<string, number>;
  entered: Map<string, number>;
  spots: Map<string, { x: number; y: number }>;
};
const ENTER_MS = 520;

/**
 * A keyed list whose items fade in when added, fade out when removed, and slide to their new
 * place when the list reorders. Children must be plain elements (button, div, li…) with keys.
 */
export function AnimatedList({ as = "div", children, exitMs = 220, ...rest }: ListProps) {
  const reduced = useReducedMotion();
  const host = useRef<HTMLElement>(null);
  const [, redraw] = useState(0);
  const memory = useRef<Memory>({
    mounted: false,
    order: [],
    nodes: new Map(),
    leaving: new Map(),
    entered: new Map(),
    spots: new Map(),
  });
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  const past = memory.current;
  const now = Date.now();

  const live = new Map<string, ReactElement<{ className?: string }>>();
  Children.toArray(children).forEach((child) => {
    if (isValidElement<{ className?: string }>(child) && child.key != null)
      live.set(String(child.key), child);
  });

  // Items that just disappeared stay on screen (inert) until their exit has played.
  const order = [...live.keys()];
  if (!reduced) {
    past.order.forEach((key, index) => {
      if (live.has(key) || !past.nodes.has(key) || (past.leaving.get(key) ?? Infinity) <= now)
        return;
      const before = past.order
        .slice(0, index)
        .reverse()
        .find((k) => order.includes(k));
      order.splice(before === undefined ? 0 : order.indexOf(before) + 1, 0, key);
    });
  }

  const rendered = order.map((key) => {
    const node = live.get(key);
    if (node) {
      const entering =
        past.mounted &&
        !reduced &&
        now - (past.entered.get(key) ?? (past.nodes.has(key) ? 0 : now)) < ENTER_MS;
      return cloneElement(node, {
        className: cx(node.props.className, entering && "is-entering"),
        "data-flip": key,
      } as object);
    }
    const gone = past.nodes.get(key);
    return gone
      ? cloneElement(gone, {
          className: cx(gone.props.className, "is-leaving"),
          "data-flip": key,
          "aria-hidden": true,
          inert: true,
        } as object)
      : null;
  });

  useIsoLayoutEffect(() => {
    const store = memory.current;
    const stamp = Date.now();
    order.forEach((key) => {
      const node = live.get(key);
      if (node) {
        if (store.mounted && !store.nodes.has(key)) store.entered.set(key, stamp);
        store.nodes.set(key, node);
        store.leaving.delete(key);
      } else if (!store.leaving.has(key)) {
        store.leaving.set(key, stamp + exitMs);
        const timer = setTimeout(() => {
          timers.current.delete(timer);
          redraw((n) => n + 1);
        }, exitMs + 30);
        timers.current.add(timer);
      }
    });
    [...store.nodes.keys()].forEach((key) => {
      if (!order.includes(key)) {
        store.nodes.delete(key);
        store.leaving.delete(key);
        store.entered.delete(key);
      }
    });
    store.entered.forEach((at, key) => {
      if (stamp - at > ENTER_MS) store.entered.delete(key);
    });

    // FLIP: anything that kept its key but changed position slides there instead of jumping.
    const spots = new Map<string, { x: number; y: number }>();
    host.current?.querySelectorAll<HTMLElement>(":scope > [data-flip]").forEach((el) => {
      const key = el.dataset["flip"] ?? "";
      const spot = { x: el.offsetLeft, y: el.offsetTop };
      spots.set(key, spot);
      const before = store.spots.get(key);
      if (!before || reduced || !store.mounted || !live.has(key)) return;
      const dx = before.x - spot.x;
      const dy = before.y - spot.y;
      if ((dx || dy) && typeof el.animate === "function") {
        (el.getAnimations?.() ?? []).forEach((animation) => {
          if (animation.id === "bookslot-flip") animation.cancel();
        });
        el.animate(
          [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "translate(0, 0)" }],
          { id: "bookslot-flip", duration: 300, easing: "cubic-bezier(.22, 1, .36, 1)" },
        );
      }
    });
    store.spots = spots;
    store.order = order;
    store.mounted = true;
  });

  useEffect(() => {
    const pending = timers.current;
    return () => pending.forEach(clearTimeout);
  }, []);

  return createElement(as, { ...rest, ref: host }, rendered);
}

type GlideProps = HTMLAttributes<HTMLElement> & {
  as?: string;
  selector?: string;
  children?: ReactNode;
};

/**
 * A group (tabs, segmented control, navigation) with one selection pill that travels to the
 * selected child instead of disappearing and reappearing. The selected child is found by `selector`.
 */
export function Glide({
  as = "div",
  selector = ".selected",
  className,
  children,
  ...rest
}: GlideProps) {
  const host = useRef<HTMLElement>(null);
  const pill = useRef<HTMLSpanElement>(null);

  useIsoLayoutEffect(() => {
    const box = host.current;
    const mark = pill.current;
    if (!box || !mark) return;
    const place = () => {
      const target = box.querySelector<HTMLElement>(selector);
      if (!target || !target.offsetWidth) {
        mark.style.opacity = "0";
        return;
      }
      const outer = box.getBoundingClientRect();
      const inner = target.getBoundingClientRect();
      mark.style.opacity = "1";
      mark.style.width = `${inner.width}px`;
      mark.style.height = `${inner.height}px`;
      mark.style.transform = `translate(${inner.left - outer.left - box.clientLeft + box.scrollLeft}px, ${inner.top - outer.top - box.clientTop + box.scrollTop}px)`;
    };
    place();
    if (!box.dataset["glide"]) {
      box.dataset["glide"] = "ready";
      requestAnimationFrame(() => {
        box.dataset["glide"] = "on";
      });
    }
    if (typeof ResizeObserver === "undefined") return;
    const watcher = new ResizeObserver(place);
    watcher.observe(box);
    return () => watcher.disconnect();
  });

  return createElement(
    as,
    { ...rest, className: cx("glide", className), ref: host },
    <span className="glide-pill" ref={pill} aria-hidden="true" key="glide-pill" />,
    children,
  );
}

/** Content that opens and closes with a smooth height change, and leaves the page once closed. */
export function Collapse({
  open,
  children,
  className,
}: {
  open: boolean;
  children: ReactNode;
  className?: string;
}) {
  const [present, setPresent] = useState(open);
  useEffect(() => {
    if (open) {
      setPresent(true);
      return;
    }
    const timer = setTimeout(() => setPresent(false), prefersReducedMotion() ? 0 : 260);
    return () => clearTimeout(timer);
  }, [open]);
  if (!open && !present) return null;
  return (
    <div className={cx("fold", className)} data-open={open} inert={!open} aria-hidden={!open}>
      <div>{children}</div>
    </div>
  );
}

/** One step of a multi-step flow. Slides in from the side the visitor is travelling towards. */
export function StepView({
  id,
  index,
  children,
  className,
  manageFocus = false,
}: {
  id: string | number;
  index: number;
  children: ReactNode;
  className?: string;
  manageFocus?: boolean;
}) {
  const last = useRef({ index, dir: "forward" });
  const host = useRef<HTMLDivElement>(null);
  const previous = useRef(id);
  useEffect(() => {
    if (previous.current === id) return;
    previous.current = id;
    if (!manageFocus) return;
    const heading = host.current?.querySelector<HTMLElement>("h1, h2, h3");
    if (!heading) return;
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
    const bounds = heading.getBoundingClientRect();
    if (bounds.top < 88 || bounds.bottom > window.innerHeight - 24) {
      heading.scrollIntoView({
        block: "start",
        behavior: prefersReducedMotion() ? "instant" : "smooth",
      });
    }
  }, [id, manageFocus]);
  if (last.current.index !== index)
    last.current = { index, dir: index > last.current.index ? "forward" : "back" };
  return (
    <div key={id} ref={host} className={cx("step-view", className)} data-dir={last.current.dir}>
      {children}
    </div>
  );
}

/** Remembers which way a value moved, for direction-aware transitions (calendar dates, months). */
export function useDirection(value: string | number) {
  const last = useRef({ value, dir: "forward" });
  if (last.current.value !== value)
    last.current = { value, dir: value > last.current.value ? "forward" : "back" };
  return last.current.dir;
}

/** A check mark that draws itself. Only render it for something that genuinely succeeded. */
export function SuccessCheck({ size = 60 }: { size?: number }) {
  return (
    <span
      className="success-check"
      style={{ width: size, height: size } as CSSProperties}
      aria-hidden="true"
    >
      <svg viewBox="0 0 52 52" width={size} height={size} fill="none">
        <circle cx="26" cy="26" r="24" />
        <path d="M15.5 27.5l7 7 14-15.5" />
      </svg>
    </span>
  );
}

/** Fades a section in the first time it scrolls into view. Content already on screen is left alone. */
export function Reveal({
  as = "div",
  children,
  ...rest
}: HTMLAttributes<HTMLElement> & { as?: string; children?: ReactNode }) {
  const host = useRef<HTMLElement>(null);
  useEffect(() => {
    const el = host.current;
    if (!el || prefersReducedMotion() || typeof IntersectionObserver === "undefined") return;
    if (el.getBoundingClientRect().top < window.innerHeight * 0.92) return;
    el.dataset["inview"] = "false";
    const watcher = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          el.dataset["inview"] = "true";
          watcher.disconnect();
        }
      },
      { rootMargin: "0px 0px -8% 0px" },
    );
    watcher.observe(el);
    return () => watcher.disconnect();
  }, []);
  return createElement(as, { ...rest, ref: host }, children);
}

/** Runs a visual change as a short cross-fade where the browser supports it (used for the theme switch). */
export function withCrossFade(change: () => void) {
  const doc = document as Document & { startViewTransition?: (callback: () => void) => unknown };
  if (prefersReducedMotion() || typeof doc.startViewTransition !== "function") change();
  else doc.startViewTransition(change);
}
