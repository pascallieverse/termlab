import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Icon } from "./ui";

/** A highlighted mirror keeps native textarea selection, undo, and IME behavior. */
export function EnvEditor({ value, onChange, disabled, onKeyDown }: {
  value: string;
  onChange(value: string): void;
  disabled: boolean;
  /** Key presses in the text and in the find field, e.g. for a save shortcut. */
  onKeyDown(event: KeyboardEvent<HTMLElement>): void;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  const mirror = useRef<HTMLPreElement>(null);
  const marks = useRef<HTMLPreElement>(null);
  const findInput = useRef<HTMLInputElement>(null);
  // The textarea reports its value with \n line ends; offsets below index into that text.
  const text = useMemo(() => value.replace(/\r\n?/g, "\n"), [value]);
  const highlighted = useMemo(() => highlightEnv(text), [text]);

  // Find: WKWebView has no find bar of its own, so the editor brings one.
  const [findOpen, setFindOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [current, setCurrent] = useState(0);
  const matches = useMemo(() => (findOpen ? findAll(text, query) : []), [findOpen, text, query]);
  const active = matches.length ? Math.min(current, matches.length - 1) : -1;

  function sync() {
    const textarea = input.current;
    if (!textarea) return;
    for (const pre of [mirror.current, marks.current]) {
      if (!pre) continue;
      // Match the text viewport even with non-overlay scrollbars or manual resizing.
      pre.style.width = `${textarea.clientWidth}px`;
      pre.style.height = `${textarea.clientHeight}px`;
      pre.scrollTop = textarea.scrollTop;
      pre.scrollLeft = textarea.scrollLeft;
    }
  }

  useLayoutEffect(() => {
    const observer = new ResizeObserver(sync);
    if (input.current) observer.observe(input.current);
    sync();
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(sync, [value, findOpen]);

  // Bring the current match into view; the mark's box gives its position, tabs included.
  useLayoutEffect(() => {
    const textarea = input.current;
    const mark = marks.current?.querySelector<HTMLElement>("mark.current");
    if (!textarea || !mark) return;
    const margin = 24;
    const { offsetTop: top, offsetLeft: left, offsetHeight: height, offsetWidth: width } = mark;
    if (top < textarea.scrollTop + margin) textarea.scrollTop = top - margin;
    else if (top + height > textarea.scrollTop + textarea.clientHeight - margin) {
      textarea.scrollTop = top + height - textarea.clientHeight + margin;
    }
    if (left < textarea.scrollLeft + margin) textarea.scrollLeft = left - margin;
    else if (left + width > textarea.scrollLeft + textarea.clientWidth - margin) {
      textarea.scrollLeft = left + width - textarea.clientWidth + margin;
    }
    sync();
  }, [active, matches]);

  function openFind() {
    const textarea = input.current;
    const selected = textarea ? textarea.value.slice(textarea.selectionStart, textarea.selectionEnd) : "";
    if (selected && !selected.includes("\n")) {
      setQuery(selected);
      setCurrent(Math.max(0, findAll(text, selected).findIndex(([start]) => start >= (textarea?.selectionStart ?? 0))));
    }
    setFindOpen(true);
    // The field may not exist yet; focus once it's rendered.
    requestAnimationFrame(() => {
      findInput.current?.focus();
      findInput.current?.select();
    });
  }

  function closeFind() {
    setFindOpen(false);
    const textarea = input.current;
    if (!textarea) return;
    textarea.focus();
    // Leave the caret on the match you were looking at, as a browser's find bar does.
    if (active >= 0) {
      const scroll = [textarea.scrollTop, textarea.scrollLeft];
      textarea.setSelectionRange(...matches[active]);
      [textarea.scrollTop, textarea.scrollLeft] = scroll;
    }
  }

  function step(by: number) {
    if (matches.length) setCurrent((active + by + matches.length) % matches.length);
  }

  function editorKeys(e: KeyboardEvent<HTMLElement>) {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && !e.altKey && e.key.toLowerCase() === "f") {
      e.preventDefault();
      openFind();
      return;
    }
    if (mod && !e.altKey && e.key.toLowerCase() === "g" && findOpen) {
      e.preventDefault();
      step(e.shiftKey ? -1 : 1);
      return;
    }
    onKeyDown(e);
  }

  return (
    <div className="env-editor-wrap" onKeyDown={editorKeys}>
      {findOpen && (
        <div className="env-find" role="search">
          <div className="search-field env-find-field">
            <Icon name="search" size={15} />
            <label htmlFor="env-find-q" className="sr">Find in .env</label>
            <input
              ref={findInput}
              id="env-find-q"
              placeholder="Find"
              value={query}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              onChange={(e) => { setQuery(e.target.value); setCurrent(0); }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  step(e.shiftKey ? -1 : 1);
                } else if (e.key === "Escape") {
                  // Closes the find bar, not the dialog.
                  e.preventDefault();
                  e.stopPropagation();
                  closeFind();
                }
              }}
            />
            <span className="env-find-count muted small" aria-live="polite">
              {query ? (matches.length ? `${active + 1} of ${matches.length}` : "No results") : ""}
            </span>
          </div>
          <button className="icon-btn small env-find-prev" aria-label="Previous match" title="Previous match (Shift+Enter)"
            disabled={!matches.length} onClick={() => step(-1)}>
            <Icon name="chevron" size={15} />
          </button>
          <button className="icon-btn small env-find-next" aria-label="Next match" title="Next match (Enter)"
            disabled={!matches.length} onClick={() => step(1)}>
            <Icon name="chevron" size={15} />
          </button>
          <button className="icon-btn small" aria-label="Close find" title="Close (Esc)" onClick={closeFind}>
            <Icon name="close" size={15} />
          </button>
        </div>
      )}
      <div className="env-editor">
        {findOpen && (
          <pre ref={marks} className="env-editor-text env-editor-marks" aria-hidden="true">
            {markMatches(text, matches, active)}{" "}
          </pre>
        )}
        <pre ref={mirror} className="env-editor-text env-editor-highlight" aria-hidden="true">
          {highlighted}{" "}
        </pre>
        <textarea
          ref={input}
          id="env-content"
          className="env-editor-text env-editor-input"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onScroll={sync}
          disabled={disabled}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          wrap="off"
        />
      </div>
    </div>
  );
}

/** Case-insensitive, non-overlapping matches as [start, end] offsets. */
export function findAll(text: string, query: string): [number, number][] {
  if (!query) return [];
  const haystack = text.toLowerCase();
  const needle = query.toLowerCase();
  // Lower-casing can change a string's length (e.g. "İ"); then offsets wouldn't line up.
  if (haystack.length !== text.length || needle.length !== query.length) return [];
  const result: [number, number][] = [];
  for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + needle.length)) {
    result.push([i, i + needle.length]);
  }
  return result;
}

// The text again, invisible, with the matches as marks: it sits under the highlighted text.
function markMatches(text: string, matches: [number, number][], active: number): ReactNode[] {
  const result: ReactNode[] = [];
  let end = 0;
  matches.forEach(([start, stop], i) => {
    result.push(text.slice(end, start));
    result.push(<mark key={start} className={i === active ? "current" : undefined}>{text.slice(start, stop)}</mark>);
    end = stop;
  });
  result.push(text.slice(end));
  return result;
}

// Quoted values can span lines; # inside a quoted value is not a comment.
// Rendering text nodes (rather than HTML) keeps file contents literal.
function highlightEnv(text: string): ReactNode[] {
  const tokens = /(^[ \t]*)(export[ \t]+)?([A-Za-z_][\w.-]*)([ \t]*=)|"(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:[^'])*(?:'|$)|#[^\n]*|\$\{[^}\n]*\}|\$[A-Za-z_][\w]*|\b(?:true|false|null)\b|\b\d+(?:\.\d+)?\b/gm;
  const result: ReactNode[] = [];
  let end = 0;
  for (const match of text.matchAll(tokens)) {
    const start = match.index;
    result.push(text.slice(end, start));
    if (match[3] !== undefined) {
      result.push(
        <span key={start}>
          {match[1]}
          {match[2] && <span className="env-token-keyword">{match[2]}</span>}
          <span className="env-token-key">{match[3]}</span>
          <span className="env-token-equals">{match[4]}</span>
        </span>,
      );
    } else {
      const token = match[0];
      const kind = token.startsWith("#") ? "comment"
        : token.startsWith('"') || token.startsWith("'") ? "string"
        : token.startsWith("$") ? "key"
        : "keyword";
      result.push(<span key={start} className={`env-token-${kind}`}>{token}</span>);
    }
    end = start + match[0].length;
  }
  result.push(text.slice(end));
  return result;
}
