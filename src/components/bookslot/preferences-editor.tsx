import { useState } from "react";
import { updatePreferences, type Preferences } from "@/lib/bookslot";
import { useDemo } from "./provider";
import { useResourceMutation } from "./use-resource-mutation";

export function usePreferencesEditor() {
  const demo = useDemo(),
    mutate = useResourceMutation();
  const [draft, setDraft] = useState<{ preferences: Preferences; version: number } | null>(null);
  const [error, setError] = useState("");
  const prefs = draft?.preferences ?? demo.prefs;
  const set = (change: Partial<Preferences>, summary?: string) => {
    if (!demo.persistentWorkspace)
      return demo.run((state, now) => updatePreferences(state, change, now, summary));
    if (!demo.persistentWorkspace.canManage || !demo.persistentWorkspace.version)
      return { state: demo, error: "You do not have permission to edit these settings." };
    setDraft({
      version: draft?.version ?? demo.persistentWorkspace.version,
      preferences: { ...prefs, ...change },
    });
    setError("");
    return { state: demo };
  };
  const save = async () => {
    if (!draft) return;
    const result = await mutate(
      { kind: "preferences.save", expectedVersion: draft.version, preferences: draft.preferences },
      (state, now) => updatePreferences(state, draft.preferences, now),
      "Settings saved.",
    );
    setError(result.error || "");
    if (!result.error) setDraft(null);
  };
  return {
    prefs,
    set,
    dirty: !!draft,
    error,
    save,
    discard: () => {
      setDraft(null);
      setError("");
    },
    saving: demo.persistentWorkspace?.saving === true,
    canEdit: !demo.persistentWorkspace || demo.persistentWorkspace.canManage === true,
  };
}
export function PreferencesSaveBar({
  editor,
  blocked = false,
}: {
  editor: ReturnType<typeof usePreferencesEditor>;
  blocked?: boolean;
}) {
  if (!editor.dirty) return null;
  return (
    <div className="inset-panel">
      <p role="status">You have unsaved settings changes.</p>
      {editor.error && <p role="alert">{editor.error}</p>}
      <button
        className="button primary"
        disabled={editor.saving || !editor.canEdit || blocked}
        onClick={() => void editor.save()}
      >
        {editor.saving ? "Saving…" : "Save settings"}
      </button>
      <button className="button" disabled={editor.saving} onClick={editor.discard}>
        Discard draft
      </button>
    </div>
  );
}
