// Small presentation pieces shared by every Bookslot screen.
import { useId, type ReactNode } from "react";
import { Info } from "lucide-react";
import { Toaster } from "sonner";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { statusTone, type Status } from "@/lib/bookslot";
import { useChanged } from "./motion";
import { useDemo } from "./provider";

export function Brand() {
  return (
    <span className="brand">
      <span className="brand-symbol" aria-hidden="true">
        <span />
        <span />
        <span />
      </span>
      bookslot<span className="brand-dot">.</span>
    </span>
  );
}

export function Avatar({
  name,
  color = "lavender",
  small = false,
}: {
  name: string;
  color?: string;
  small?: boolean;
}) {
  return (
    <span className={`avatar ${color} ${small ? "small" : ""}`} aria-hidden="true">
      {name}
    </span>
  );
}

export function StatusBadge({ status }: { status: Status }) {
  // When the status changes in front of the user, the badge colour eases over and a tick draws for good news.
  const changed = useChanged(status, 1200);
  const tone = statusTone(status);
  return (
    <span className={`status ${tone} ${changed ? "is-changed" : ""}`}>
      {changed && tone === "good" ? (
        <svg className="status-tick" viewBox="0 0 12 12" aria-hidden="true">
          <path d="M2 6.5l2.6 2.6L10 3.5" />
        </svg>
      ) : (
        <span />
      )}
      {status}
    </span>
  );
}

export function Tag({
  tone = "pending",
  children,
}: {
  tone?: "good" | "pending" | "bad" | "active";
  children: ReactNode;
}) {
  return <span className={`status ${tone}`}>{children}</span>;
}

export function PageHeader({
  eyebrow,
  title,
  description,
  children,
}: {
  eyebrow?: string;
  title: string;
  description: string;
  children?: ReactNode;
}) {
  return (
    <div className="page-heading">
      <div>
        {eyebrow && <span className="eyebrow">{eyebrow}</span>}
        <h1>{title}</h1>
        <p>{description}</p>
      </div>
      {children && <div className="heading-actions">{children}</div>}
    </div>
  );
}

export function Field({
  label,
  hint,
  error,
  children,
}: {
  label: string;
  hint?: string;
  error?: string | undefined;
  children: ReactNode;
}) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
      {hint && !error && <small className="field-hint">{hint}</small>}
      {error && (
        <small className="field-error" role="alert">
          {error}
        </small>
      )}
    </label>
  );
}

export function NumberField({
  label,
  value,
  onChange,
  min = 0,
  max = 168,
  hint,
  suffix,
  disabled = false,
}: {
  label: string;
  value: number;
  onChange: (n: number) => void;
  min?: number;
  max?: number;
  hint?: string;
  suffix?: string;
  disabled?: boolean;
}) {
  return (
    <Field label={label} {...(hint ? { hint } : {})}>
      <span className="number-input">
        <input
          type="number"
          aria-label={label}
          inputMode="numeric"
          min={min}
          max={max}
          disabled={disabled}
          value={value}
          onChange={(e) =>
            onChange(Math.max(min, Math.min(max, Math.round(Number(e.target.value) || 0))))
          }
        />
        {suffix && <em>{suffix}</em>}
      </span>
    </Field>
  );
}

export function Toggle({
  label,
  description,
  checked,
  onChange,
  disabled = false,
}: {
  label: string;
  description?: string;
  checked: boolean;
  onChange: (b: boolean) => void;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <div className="toggle-row">
      <label htmlFor={id}>
        <strong>{label}</strong>
        {description && <small>{description}</small>}
      </label>
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        className="switch"
        onClick={() => onChange(!checked)}
      >
        <span />
      </button>
    </div>
  );
}

/** Slot Rescue's mark: the brand's three bars, with the middle one — the recovered slot — filling in. */
export function RescueMark({
  waiting = false,
  pulseKey,
}: {
  waiting?: boolean;
  pulseKey?: string | number;
}) {
  return (
    <span className={`rescue-mark ${waiting ? "is-waiting" : ""}`} aria-hidden="true">
      <i />
      <i className="rescued" key={pulseKey} />
      <i />
    </span>
  );
}

/** Toasts follow the workspace theme. */
export function Toasts() {
  const { dark } = useDemo();
  return <Toaster position="bottom-right" richColors theme={dark ? "dark" : "light"} />;
}

/** A clear marker that something on screen is simulated. */
export function DemoNote({ children }: { children: ReactNode }) {
  return (
    <p className="simulation-note">
      <Info size={15} aria-hidden="true" />
      <span>{children}</span>
    </p>
  );
}

export function EmptyState({
  icon,
  title,
  children,
}: {
  icon?: ReactNode;
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className="empty-state">
      {icon}
      <h3>{title}</h3>
      {children}
    </div>
  );
}

/** Accessible confirmation for destructive actions; the child is the trigger button. */
export function Confirm({
  title,
  description,
  confirmLabel,
  onConfirm,
  children,
}: {
  title: string;
  description: string;
  confirmLabel: string;
  onConfirm: () => void;
  children: ReactNode;
}) {
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>{children}</AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Keep as is</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm}>{confirmLabel}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function LoadingScreen({ label = "Opening your workspace…" }: { label?: string }) {
  return (
    <div className="loading-screen" role="status">
      <Brand />
      <span>{label}</span>
    </div>
  );
}
