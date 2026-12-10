import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import {
  MAX_FILTERS,
  animeArtFilters,
  animeArtProblem,
  danbooruTagSuggestions,
  onAnimeArtProblem,
  setAnimeArtFilters,
  type TagSuggestion,
} from "./AnimeCard";
import { Icon } from "./ui";

const readable = (tag: string) => tag.replace(/_/g, " ");
const asTag = (text: string) => text.trim().replace(/\s+/g, "_");

/**
 * The Danbooru filters for the sidebar's pictures: tags they must all have, shown as chips;
 * a tag typed with "-" in front leaves pictures with it out. Danbooru suggests tags as you
 * type, and the rest of the highlighted one shows greyed out in the field. Tab, → or Enter
 * adds it (Enter adds what's typed when nothing is suggested), Backspace in the empty field
 * removes the last filter, and Esc closes the list.
 */
export function AnimeArtSearch({ labelledBy }: { labelledBy: string }) {
  const [filters, setFilters] = useState(animeArtFilters);
  const [text, setText] = useState("");
  const [suggestions, setSuggestions] = useState<TagSuggestion[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [problem, setProblem] = useState(animeArtProblem);
  const field = useRef<HTMLInputElement>(null);
  const listId = useId();
  const full = filters.length >= MAX_FILTERS;

  useEffect(() => onAnimeArtProblem(() => setProblem(animeArtProblem())), []);

  // "-" in front leaves a tag out; the suggestions are for the tag itself.
  const exclude = text.trimStart().startsWith("-");
  const query = text.trim().replace(/^-+/, "").trim();

  // Suggestions for what's typed, a moment after typing stops.
  useEffect(() => {
    if (!open || query.length < 2) {
      setSuggestions([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      danbooruTagSuggestions(query).then(
        (list) => {
          if (cancelled) return;
          const fresh = list.filter((t) => !filters.includes(t.value) && !filters.includes(`-${t.value}`));
          setSuggestions(fresh);
          // Danbooru also matches later words ("frie" → "kemono friends" first): start on the
          // first one that continues what's typed, so it can be finished in place.
          const q = query.toLowerCase();
          setActive(Math.max(0, fresh.findIndex((t) => t.label.toLowerCase().startsWith(q))));
        },
        () => !cancelled && setSuggestions([]),
      );
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, open, filters]);

  const shown = open ? suggestions : [];
  const current = shown[Math.min(active, shown.length - 1)];
  // The rest of the highlighted suggestion, when it continues what's typed (after any "-").
  const typedTag = text.trimStart().replace(/^-+/, "");
  const completion =
    current && typedTag && current.label.toLowerCase().startsWith(typedTag.toLowerCase())
      ? current.label.slice(typedTag.length)
      : "";

  function save(next: string[]) {
    setFilters(next);
    setAnimeArtFilters(next);
  }

  function add(tag: string) {
    const bare = tag.replace(/^-+/, "");
    if (!bare || full) return;
    const value = (exclude ? "-" : "") + bare;
    if (!filters.includes(value)) save([...filters, value]);
    setText("");
    setSuggestions([]);
  }

  function remove(tag: string) {
    save(filters.filter((f) => f !== tag));
    field.current?.focus();
  }

  function onKey(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!open) return setOpen(true);
      if (shown.length) setActive((i) => (i + (e.key === "ArrowDown" ? 1 : shown.length - 1)) % shown.length);
    } else if (
      current &&
      ((e.key === "Tab" && !e.shiftKey) || (e.key === "ArrowRight" && completion && field.current?.selectionStart === text.length))
    ) {
      e.preventDefault();
      e.stopPropagation();
      add(current.value);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const exact = shown.find((s) => readable(s.value).toLowerCase() === query.toLowerCase());
      add(exact ? exact.value : current ? current.value : asTag(query));
    } else if (e.key === "Backspace" && !text && filters.length) {
      e.preventDefault();
      save(filters.slice(0, -1));
    } else if (e.key === "Escape" && shown.length) {
      e.stopPropagation();
      setOpen(false);
    }
  }

  return (
    <div className="art-search">
      <div
        className="art-search-field"
        onMouseDown={(e) => {
          // A click on the field's empty space goes to the text box.
          if (e.target === e.currentTarget) {
            e.preventDefault();
            field.current?.focus();
          }
        }}
      >
        <Icon name="search" size={13} />
        {filters.length > 0 && (
          <ul className="art-search-chips" aria-label="Filters">
            {filters.map((f) => {
              const out = f.startsWith("-");
              const name = readable(out ? f.slice(1) : f);
              return (
                <li key={f} className={`art-chip${out ? " excluded" : ""}`} title={out ? `Without ${name}` : `With ${name}`}>
                  <span>{out ? `not ${name}` : name}</span>
                  <button aria-label={`Remove ${out ? `not ${name}` : name}`} onMouseDown={(e) => e.preventDefault()} onClick={() => remove(f)}>
                    <Icon name="close" size={10} />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        <div className="art-search-input">
          {/* What's typed (invisible), then the rest of the suggestion, under the field. */}
          <span className="art-search-ghost" aria-hidden="true">
            <span>{text}</span>
            {completion}
          </span>
          <input
            ref={field}
            className="input"
            role="combobox"
            aria-labelledby={labelledBy}
            aria-expanded={shown.length > 0}
            aria-controls={listId}
            aria-autocomplete="both"
            aria-activedescendant={current ? `${listId}-${shown.indexOf(current)}` : undefined}
            value={text}
            maxLength={100}
            disabled={full}
            autoComplete="off"
            spellCheck={false}
            placeholder={full ? `Up to ${MAX_FILTERS} tags` : filters.length ? "Add a tag…" : "Any picture"}
            onChange={(e) => {
              setText(e.target.value);
              setOpen(true);
            }}
            onFocus={() => setOpen(true)}
            onBlur={() => {
              // Half-typed text isn't a filter: it goes, so the field shows what's in use.
              setOpen(false);
              setText("");
            }}
            onKeyDown={onKey}
          />
        </div>
        {filters.length > 0 && (
          <button
            className="icon-btn small"
            aria-label="Remove all filters"
            title="Remove all filters"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => save([])}
          >
            <Icon name="close" size={12} />
          </button>
        )}
      </div>
      {problem && filters.length > 0 && <p className="muted small art-search-problem">{problem}</p>}
      {shown.length > 0 && (
        <div role="listbox" id={listId} aria-label="Danbooru tags" className="art-search-list">
          {shown.map((s, i) => (
            <div
              key={s.value}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={s === current}
              className={`art-search-option${s === current ? " is-active" : ""}`}
              onMouseMove={() => setActive(i)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => add(s.value)}
            >
              <span className="art-search-label">
                {exclude && <span className="art-search-not">not </span>}
                {s.label}
              </span>
              <span className="art-search-kind">{s.kind}</span>
              <span className="art-search-count">{s.count.toLocaleString()}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
