// Settings › Instructions: one text every agent follows, written into each installed agent's
// own instructions file (~/.claude/CLAUDE.md, ~/.codex/AGENTS.md, …; see
// global_instructions.rs). Saved as you type; each file can be turned off.

import { useEffect, useRef, useState, type ReactNode } from "react";
import { AGENTS } from "./agents";
import { api, errorText, type GlobalInstructions, type InstructionsFile } from "./api";
import { useStore } from "./store";
import { Icon, Monogram, shortPath } from "./ui";

/** Typing pauses this long before the text is written to the agents' files. */
const SAVE_DELAY = 800;

/** Lines offered to start from while the box is empty. */
const EXAMPLES = [
  "Answer in Spanish.",
  "Run the tests before saying something is done.",
  "Never push to main or force-push.",
  "Ask before adding a new dependency.",
  "Keep commit messages short and in English.",
];

const STATE: Record<InstructionsFile["state"], { label: string; cls: string; title: string }> = {
  in_sync: { label: "Up to date", cls: "done", title: "The file holds the text as saved here." },
  outdated: {
    label: "Out of date",
    cls: "warn",
    title: "The file holds an older or edited copy. Put back writes the text from here into it.",
  },
  not_installed: { label: "Not installed", cls: "", title: "" },
  error: { label: "Can't write", cls: "warn", title: "" },
};

type Save = "saved" | "pending" | "saving";

export function InstructionsSection({
  Group,
  Row,
}: {
  Group: (p: { title: string; note?: ReactNode; children: ReactNode }) => ReactNode;
  Row: (p: { title: ReactNode; desc?: ReactNode; labelId?: string; children?: ReactNode }) => ReactNode;
}) {
  const store = useStore();
  const installed = (store.agents ?? []).filter((a) => a.installed && a.agent !== "shell");
  const ids = installed.map((a) => a.agent);
  const idsKey = ids.join(",");
  const [data, setData] = useState<GlobalInstructions | null>(null);
  const [text, setText] = useState("");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveState, setSaveState] = useState<Save>("saved");
  // The text and choices as last saved, the latest typing and the pending save: read by the
  // timer and the save on unmount, which outlive the render that scheduled them.
  const saved = useRef("");
  const latest = useRef("");
  const off = useRef<string[]>([]);
  const timer = useRef<number | undefined>(undefined);
  // Saves run one after another, so an older text never lands after a newer one.
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const inFlight = useRef(0);
  const mounted = useRef(true);
  const installedRef = useRef(ids);
  installedRef.current = ids;
  const toast = store.toast;

  useEffect(() => {
    if (store.agents === null) return;
    let live = true;
    api.globalInstructions(installedRef.current).then(
      (g) => {
        if (!live) return;
        // Typing that's still waiting to be saved wins.
        if (latest.current === saved.current) {
          saved.current = latest.current = g.text;
          setText(g.text);
        }
        off.current = g.files.filter((f) => !f.on).map((f) => f.id);
        setData(g);
      },
      (e: unknown) => live && setLoadError(errorText(e)),
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idsKey, store.agents === null]);

  // Leaving Settings keeps what was typed.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      flush();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function save(value: string) {
    const offNow = off.current;
    inFlight.current += 1;
    setSaveState("saving");
    queue.current = queue.current.then(() =>
      api
        .saveGlobalInstructions(value, offNow, installedRef.current)
        .then(
          (g) => {
            saved.current = value;
            if (mounted.current) setData(g);
          },
          (e: unknown) => toast(`Couldn't save the instructions: ${errorText(e)}`),
        )
        .finally(() => {
          inFlight.current -= 1;
          if (mounted.current && inFlight.current === 0) {
            setSaveState(latest.current === saved.current ? "saved" : "pending");
          }
        }),
    );
  }

  function flush() {
    window.clearTimeout(timer.current);
    if (latest.current !== saved.current) save(latest.current);
  }

  function change(value: string) {
    latest.current = value;
    setText(value);
    if (inFlight.current === 0) setSaveState(value === saved.current ? "saved" : "pending");
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(flush, SAVE_DELAY);
  }

  function toggle(id: string, on: boolean) {
    off.current = on ? off.current.filter((x) => x !== id) : [...off.current.filter((x) => x !== id), id];
    window.clearTimeout(timer.current);
    save(latest.current);
  }

  function putBack() {
    api.applyGlobalInstructions(installedRef.current).then(
      (g) => mounted.current && setData(g),
      (e: unknown) => toast(`Couldn't write the instructions: ${errorText(e)}`),
    );
  }

  function addExample(line: string) {
    const t = latest.current.trimEnd();
    change(t ? `${t}\n${line}` : line);
  }

  const files = (data?.files ?? []).filter((f) => f.state !== "not_installed");
  const covered = new Set(files.flatMap((f) => f.agents));
  const uncovered = installed.filter((a) => !covered.has(a.agent));
  const hasText = text.trim() !== "";
  const written = files.filter((f) => f.on && f.state === "in_sync").length;
  const problems = files.filter((f) => f.on && (f.state === "outdated" || f.state === "error")).length;

  let status: ReactNode;
  if (data === null) status = loadError ? null : "Loading…";
  else if (saveState === "saving") status = "Saving…";
  else if (saveState === "pending") status = "Typing…";
  else if (!hasText) status = "Empty: nothing is added to the agents' files.";
  else
    status = (
      <>
        <Icon name="check" size={12} /> Saved in {written} {written === 1 ? "file" : "files"}
        {problems > 0 && <span className="instructions-problem"> · {problems} need attention below</span>}
      </>
    );

  if (loadError) {
    return (
      <Group title="Your instructions">
        <Row title="Couldn't load them" desc={<span className="error-text">{loadError}</span>} />
      </Group>
    );
  }

  return (
    <>
      <Group
        title="Your instructions"
        note="Agents read these when a session starts and follow them throughout. They don't appear in the conversation. Sessions that are already running keep what they read when they started."
      >
        <div className="instructions-editor">
          <textarea
            className="instructions-text"
            aria-label="Instructions for every agent"
            placeholder="Write what every agent should always do, or never do…"
            value={text}
            disabled={data === null}
            spellCheck
            onChange={(e) => change(e.target.value)}
            onBlur={flush}
          />
          {!hasText && data !== null && (
            <div className="instructions-examples">
              <span className="muted small">Start from an example:</span>
              {EXAMPLES.map((line) => (
                <button key={line} className="chip" onClick={() => addExample(line)}>
                  <Icon name="plus" size={11} /> {line}
                </button>
              ))}
            </div>
          )}
          <div className="instructions-foot muted small" aria-live="polite">
            <span className="instructions-status">{status}</span>
            <span>Plain text or Markdown</span>
          </div>
        </div>
      </Group>
      <Group
        title="Where they go"
        note="Termlab keeps the text between two marker lines in each agent's own instructions file and leaves the rest of the file alone. Turn a file off to take the text out of it. Agents you install later get it too."
      >
        {data === null ? (
          <Row title="Looking…" />
        ) : files.length === 0 ? (
          <Row title="No agents installed" desc="Install one in Agents, and its instructions file appears here." />
        ) : (
          files.map((f) => {
            const st = STATE[f.state];
            const names = f.agents.filter((a) => ids.includes(a)).map((a) => AGENTS[a].name);
            const attention = hasText && f.on && (f.state === "outdated" || f.state === "error");
            return (
              <div key={f.id} className={`settings-row agent-row instructions-file${f.on ? "" : " off"}`}>
                <Monogram agent={f.agents.find((a) => ids.includes(a)) ?? f.agents[0]} size={26} />
                <span className="settings-row-text">
                  <span className="settings-row-title">
                    <span className="agent-name">{names.join(", ")}</span>
                    {hasText && f.on && (
                      <span className={`tag small ${st.cls}`} title={f.error ?? st.title}>
                        {st.label}
                      </span>
                    )}
                    {hasText && !f.on && <span className="tag small">Off</span>}
                  </span>
                  <span className="mono muted small agent-install-command" title={f.path}>
                    {shortPath(f.path)}
                  </span>
                  {f.error && <span className="error-text small">{f.error}</span>}
                </span>
                {attention && f.state === "outdated" && (
                  <button className="btn small" onClick={putBack} title={st.title}>
                    Put back
                  </button>
                )}
                <input
                  type="checkbox"
                  role="switch"
                  className="switch"
                  aria-label={`Instructions in ${names.join(", ")}'s file`}
                  checked={f.on}
                  onChange={(e) => toggle(f.id, e.target.checked)}
                />
              </div>
            );
          })
        )}
        {uncovered.length > 0 && (
          <Row
            title={<span className="muted">{uncovered.map((a) => a.name).join(", ")}</span>}
            desc="No instructions file of its own for the whole computer, so these don't reach it."
          />
        )}
      </Group>
    </>
  );
}
