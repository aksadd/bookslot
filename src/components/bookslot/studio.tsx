import { useCallback, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { ArrowDown, ArrowUp, ArrowUpRight, Monitor, Smartphone } from "lucide-react";
import { updateBusiness } from "@/lib/bookslot";
import { Booking } from "./booking";
import { Glide } from "./motion";
import { useDemo } from "./provider";
import { Field, PageHeader, Toggle } from "./ui";
import { PublicationControls } from "./publication-controls";
import { PreferencesSaveBar, usePreferencesEditor } from "./preferences-editor";
import { useResourceMutation } from "./use-resource-mutation";

const ACCENTS = [
  ["#5f55b8", "Indigo"],
  ["#7c5cbf", "Lavender"],
  ["#2f7d6b", "Sage"],
  ["#b45f3c", "Terracotta"],
  ["#2d6ea8", "Ocean"],
  ["#33323d", "Ink"],
] as const;

/** A fixed-size booking canvas, shared with the public page, above its editor. */
export function Studio() {
  const { business, industry, services, run, persistentWorkspace: live } = useDemo();
  const editor = usePreferencesEditor();
  const mutate = useResourceMutation();
  const { prefs } = editor;
  const canEdit = editor.canEdit;
  const saving = live?.saving === true;
  const [profileDraft, setProfileDraft] = useState<{
    name: string;
    industry: string;
    version: number;
  } | null>(null);
  const [profileError, setProfileError] = useState("");
  const profileName = profileDraft?.name ?? business;
  const profileIndustry = profileDraft?.industry ?? industry;
  const [device, setDevice] = useState<"mobile" | "desktop">(() =>
    typeof window !== "undefined" && window.innerWidth < 850 ? "mobile" : "desktop",
  );
  const viewport = useRef<HTMLDivElement>(null);
  const revealStep = useCallback(() => {
    const frame = viewport.current;
    const heading = frame?.querySelector<HTMLElement>(".booking-step-heading h2");
    if (!frame || !heading) return;
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
    const bounds = frame.getBoundingClientRect();
    const target = heading.getBoundingClientRect();
    if (target.top < bounds.top + 16 || target.bottom > bounds.bottom - 16) {
      frame.scrollTo({
        top: Math.max(0, frame.scrollTop + target.top - bounds.top - 24),
        behavior: "instant",
      });
    }
  }, []);
  function changeDevice(next: "mobile" | "desktop") {
    setDevice(next);
    viewport.current?.scrollTo({ top: 0, left: 0, behavior: "instant" });
  }
  const set = (change: Parameters<typeof editor.set>[0]) => editor.set(change);
  const enabled = services.filter((s) => s.enabled !== false).map((s) => s.name);
  const order = [
    ...prefs.serviceOrder.filter((n) => enabled.includes(n)),
    ...enabled.filter((n) => !prefs.serviceOrder.includes(n)),
  ];

  function move(name: string, direction: number) {
    const next = [...order];
    const i = next.indexOf(name);
    const other = next[i + direction];
    if (i < 0 || !other) return;
    next[i + direction] = name;
    next[i] = other;
    set({ serviceOrder: next });
  }

  function editProfile(change: { name?: string; industry?: string }) {
    if (!live) {
      run(
        (state) =>
          updateBusiness(state, {
            ...(change.name !== undefined ? { business: change.name } : {}),
            ...(change.industry !== undefined ? { industry: change.industry } : {}),
          }),
        { quiet: true },
      );
      return;
    }
    if (!canEdit || !live.version) return;
    setProfileDraft({
      name: change.name ?? profileName,
      industry: change.industry ?? profileIndustry,
      version: profileDraft?.version ?? live.version,
    });
    setProfileError("");
  }

  async function saveProfile() {
    if (!profileDraft || !live) return;
    const result = await mutate(
      {
        kind: "business.save",
        expectedVersion: profileDraft.version,
        name: profileDraft.name,
        industry: profileDraft.industry,
      },
      (state) =>
        updateBusiness(state, {
          business: profileDraft.name,
          industry: profileDraft.industry,
        }),
      "Business profile saved.",
    );
    setProfileError(result.error || "");
    if (!result.error) setProfileDraft(null);
  }

  return (
    <>
      <PageHeader
        title="Booking Page Studio"
        description={
          live
            ? "Shape what customers see. Save changes to your workspace to update the public booking page."
            : "Shape what customers see. Changes are saved as you make them and appear on your public booking page."
        }
      >
        <Link className="button" to="/book" search={live ? { business: live.id } : {}}>
          <ArrowUpRight size={15} />
          Open booking page
        </Link>
      </PageHeader>
      {live && (
        <PublicationControls
          id={live.id}
          actorId={live.actorId || ""}
          published={live.published === true}
          canManage={live.canManage === true}
          {...(live.version ? { version: live.version } : {})}
          {...(live.eventCursor ? { eventCursor: live.eventCursor } : {})}
          onRefresh={live.refresh}
        />
      )}
      <div className="studio-layout">
        <section className="studio-preview" aria-label="Live preview">
          <div className="studio-toolbar">
            <span>Booking preview · {device === "desktop" ? "1024" : "390"}px</span>
            <Glide className="segmented" role="group" aria-label="Preview size">
              <button
                className={device === "desktop" ? "selected" : ""}
                aria-pressed={device === "desktop"}
                onClick={() => changeDevice("desktop")}
              >
                <Monitor size={16} aria-hidden="true" /> Desktop
              </button>
              <button
                className={device === "mobile" ? "selected" : ""}
                aria-pressed={device === "mobile"}
                onClick={() => changeDevice("mobile")}
              >
                <Smartphone size={16} aria-hidden="true" /> Mobile
              </button>
            </Glide>
            <a className="text-button" href="#studio-settings">
              Edit page settings
            </a>
          </div>
          <div
            className="studio-viewport"
            ref={viewport}
            tabIndex={0}
            role="region"
            aria-label={`${device} booking preview`}
            aria-describedby="studio-hint"
          >
            <div className={`studio-device ${device}`}>
              <Booking preview onPreviewStepChange={revealStep} />
            </div>
          </div>
          <p className="muted studio-hint" id="studio-hint">
            The canvas keeps its displayed width. Scroll within the preview on smaller screens. You
            can explore every step; confirmation is disabled.
          </p>
        </section>
        <section
          id="studio-settings"
          className="panel settings-panel studio-settings"
          aria-label="Booking page settings"
        >
          <PreferencesSaveBar editor={editor} />
          {live && !canEdit && (
            <p className="muted" role="status">
              You need workspace owner or manager permission to edit booking page settings.
            </p>
          )}
          {profileDraft && live && (
            <div className="inset-panel">
              <p role="status">You have unsaved business profile changes.</p>
              {profileError && <p role="alert">{profileError}</p>}
              <button
                className="button primary"
                disabled={saving || !canEdit}
                onClick={() => void saveProfile()}
              >
                {saving ? "Saving profile…" : "Save business profile"}
              </button>
              <button
                className="button"
                disabled={saving}
                onClick={() => {
                  setProfileDraft(null);
                  setProfileError("");
                }}
              >
                Discard profile draft
              </button>
            </div>
          )}
          <h2>Identity</h2>
          <Field label="Business name">
            <input
              value={profileName}
              disabled={!canEdit}
              onChange={(e) => editProfile({ name: e.target.value })}
            />
          </Field>
          <Field label="What you do" hint="Shown above your name.">
            <input
              value={profileIndustry}
              disabled={!canEdit}
              onChange={(e) => editProfile({ industry: e.target.value })}
            />
          </Field>
          <Field label="Welcome message">
            <textarea
              value={prefs.welcome}
              maxLength={160}
              disabled={!canEdit}
              onChange={(e) => set({ welcome: e.target.value })}
            />
          </Field>

          <h2>Brand</h2>
          <div className="swatches" role="radiogroup" aria-label="Brand accent">
            {ACCENTS.map(([hex, name]) => (
              <button
                key={hex}
                role="radio"
                aria-checked={prefs.accent === hex}
                aria-label={name}
                title={name}
                style={{ background: hex }}
                className={prefs.accent === hex ? "chosen" : ""}
                disabled={!canEdit}
                onClick={() => set({ accent: hex })}
              />
            ))}
            <label className="swatch-custom">
              <span className="sr-only">Custom accent colour</span>
              <input
                type="color"
                value={prefs.accent}
                disabled={!canEdit}
                onChange={(e) => set({ accent: e.target.value })}
              />
            </label>
          </div>
          <Field label="Appearance">
            <select
              value={prefs.appearance}
              disabled={!canEdit}
              onChange={(e) => set({ appearance: e.target.value })}
            >
              <option>Light</option>
              <option>Dark</option>
              <option value="Auto">Match the visitor’s theme</option>
            </select>
          </Field>

          <h2>Services</h2>
          <Field label="Presentation">
            <select
              value={prefs.presentation}
              disabled={!canEdit}
              onChange={(e) => set({ presentation: e.target.value === "list" ? "list" : "cards" })}
            >
              <option value="cards">Cards with descriptions</option>
              <option value="list">Compact list</option>
            </select>
          </Field>
          <Toggle
            label="Show prices"
            checked={prefs.showPrices}
            disabled={!canEdit}
            onChange={(showPrices) => set({ showPrices })}
          />
          <h3>Order on the page</h3>
          {order.map((name, i) => (
            <div className="setting-row" key={name}>
              <span>{name}</span>
              <button
                className="icon-button"
                aria-label={`Move ${name} up`}
                disabled={!canEdit || i === 0}
                onClick={() => move(name, -1)}
              >
                <ArrowUp size={14} />
              </button>
              <button
                className="icon-button"
                aria-label={`Move ${name} down`}
                disabled={!canEdit || i === order.length - 1}
                onClick={() => move(name, 1)}
              >
                <ArrowDown size={14} />
              </button>
            </div>
          ))}
          {!order.length && (
            <p className="muted">
              No bookable services.{" "}
              <Link className="text-button" to="/services">
                Add or enable one
              </Link>
            </p>
          )}

          <h2>Contact & location</h2>
          <Field label="Contact email">
            <input
              type="email"
              value={prefs.contact}
              disabled={!canEdit}
              onChange={(e) => set({ contact: e.target.value })}
            />
          </Field>
          <Field label="Phone (optional)">
            <input
              type="tel"
              value={prefs.phone}
              disabled={!canEdit}
              onChange={(e) => set({ phone: e.target.value })}
            />
          </Field>
          <Field label="Address">
            <input
              value={prefs.address}
              disabled={!canEdit}
              onChange={(e) => set({ address: e.target.value })}
            />
          </Field>
        </section>
      </div>
    </>
  );
}
