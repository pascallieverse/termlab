import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";
import { Icon } from "./ui";

export const ANIME_KEY = "termlab.animeArt";
const SOURCE_KEY = "termlab.animeArtSource";
const SEARCH_KEY = "termlab.animeArtSearch";
const CHANGE_EVENT = "termlab-anime-art";

interface Art {
  url: string;
  artist: string | null;
}

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Storage unavailable: the setting lasts for this window only.
  }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

/** nekos.best serves safe-for-work anime art with the artist credited, in a few categories. */
async function nekosBest(category: string): Promise<Art> {
  const r = await fetch(`https://nekos.best/api/v2/${category}`);
  const data = (await r.json()) as { results?: { url: string; artist_name?: string }[] };
  const pick = data.results?.[0];
  if (!pick) throw new Error("no image");
  return { url: pick.url, artist: pick.artist_name ?? null };
}

interface DanbooruPost {
  id: number;
  rating?: string;
  file_ext?: string;
  large_file_url?: string;
  tag_string?: string;
  tag_string_artist?: string;
}

/** The filters found nothing. */
class NoMatch extends Error {}

/** Posts scoring above this are asked for first, to keep the quality up. */
const GOOD_SCORE = 20;
/** Higher than any post id: the cursor for the newest posts. */
const NEWEST = 2147483647;
/** Most filters a search may have. */
export const MAX_FILTERS = 6;

/** Matching posts not shown yet, per search: "Show another" takes the next without asking Danbooru again. */
const pools = new Map<string, DanbooruPost[]>();
/** Ids of the oldest and newest post each search finds; null when it finds none. */
const ranges = new Map<string, [number, number] | null>();

/** Danbooru answers in JSON; null for an error answer (a refused search, or one that timed out). */
function parse<T>(raw: string): T | null {
  try {
    const value = JSON.parse(raw) as T & { success?: boolean };
    return value && value.success === false ? null : value;
  } catch {
    return null;
  }
}

/** Posts from just below ("b<id>") or above ("a<id>") an id. Throws when Danbooru gave no list. */
async function postsAt(asked: string[], minScore: number, page: string, limit: number): Promise<DanbooruPost[]> {
  const posts = parse<DanbooruPost[]>(await api.danbooruPosts(asked, minScore, page, limit));
  if (!Array.isArray(posts)) throw new Error("Danbooru didn't answer");
  return posts;
}

/** The ids the search's posts lie between, asked once per search. */
async function idRange(asked: string[], minScore: number): Promise<[number, number] | null> {
  const key = JSON.stringify([asked, minScore]);
  if (!ranges.has(key)) {
    const [newest] = await postsAt(asked, minScore, `b${NEWEST}`, 1);
    const [oldest] = newest ? await postsAt(asked, minScore, "a0", 1) : [];
    ranges.set(key, newest && oldest ? [oldest.id, newest.id] : null);
  }
  return ranges.get(key)!;
}

/** Whether a post may be shown: rated general, an image, and passing the filters Danbooru didn't apply. */
function fits(post: DanbooruPost, filters: string[]): boolean {
  if (post.rating !== "g" || !post.large_file_url || !["jpg", "png", "webp"].includes(post.file_ext ?? "")) return false;
  const tags = new Set((post.tag_string ?? "").split(" "));
  return filters.every((f) => (f.startsWith("-") ? !tags.has(f.slice(1)) : tags.has(f)));
}

function shuffle<T>(list: T[]): T[] {
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

/**
 * A random Danbooru picture with every filter (a tag, or "-tag" for pictures without it).
 * Danbooru's "general" rating is its strictest (nothing suggestive): only those posts are
 * asked for, and each is checked for it too. Comics are left out (unreadable at sidebar size).
 *
 * Guests may search two tags at a time, so Danbooru gets the two that narrow it down most
 * (tags to have before tags to leave out) and the rest are checked here, on the 100 posts
 * just below a random id between the search's oldest and newest post. (Random page numbers
 * don't work: Danbooru times guests out a few hundred pages deep.) A search with nothing
 * above the score floor falls back to everything it finds. Danbooru is asked by the app,
 * not the web view (see `danbooru_posts`).
 */
async function danbooru(filters: string[]): Promise<Art> {
  const all = filters.includes("-comic") ? filters : [...filters, "-comic"];
  const asked = [...all.filter((f) => !f.startsWith("-")), ...all.filter((f) => f.startsWith("-"))].slice(0, 2);
  const checked = all.filter((f) => !asked.includes(f));
  // A request that fails uses up one attempt, and then "nothing found" can't be claimed.
  let error: unknown = null;
  for (const minScore of [GOOD_SCORE, 0]) {
    const key = JSON.stringify([asked, checked, minScore]);
    for (let attempt = 0; attempt < 3; attempt++) {
      let pool = pools.get(key);
      if (!pool?.length) {
        try {
          const range = await idRange(asked, minScore);
          if (!range) break;
          const [oldest, newest] = range;
          const below = oldest + 1 + Math.floor(Math.random() * (newest - oldest + 1));
          pool = shuffle((await postsAt(asked, minScore, `b${below}`, 100)).filter((p) => fits(p, checked)));
        } catch (e) {
          error = e;
          continue;
        }
        pools.set(key, pool);
      }
      const post = pool.pop();
      if (post) {
        const artists = (post.tag_string_artist ?? "").split(" ").filter(Boolean).map((a) => a.replace(/_/g, " "));
        return { url: post.large_file_url!, artist: artists.length ? artists.join(", ") : null };
      }
    }
  }
  throw error ?? new NoMatch();
}

/** Sources; only Danbooru can be searched. */
export const ANIME_SOURCES = [
  { value: "danbooru", label: "Danbooru", fetch: danbooru },
  { value: "waifu", label: "Waifus", fetch: () => nekosBest("waifu") },
  { value: "husbando", label: "Husbandos", fetch: () => nekosBest("husbando") },
  { value: "neko", label: "Catgirls", fetch: () => nekosBest("neko") },
] as const;

export interface TagSuggestion {
  /** The tag as Danbooru writes it (underscores). */
  value: string;
  /** As people read it (spaces). */
  label: string;
  kind: string;
  count: number;
}

const TAG_KINDS: Record<number, string> = { 0: "Tag", 1: "Artist", 3: "Series", 4: "Character", 5: "Meta" };

/** Danbooru's tags for what's typed so far, most used first. */
export async function danbooruTagSuggestions(query: string): Promise<TagSuggestion[]> {
  const raw = JSON.parse(await api.danbooruAutocomplete(query)) as unknown;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((t): t is { value: string; label: string; category: number; post_count: number } => typeof t?.value === "string")
    .map((t) => ({ value: t.value, label: t.label ?? t.value, kind: TAG_KINDS[t.category] ?? "Tag", count: t.post_count ?? 0 }));
}

export type AnimeSource = (typeof ANIME_SOURCES)[number]["value"];

/** Off unless turned on in Settings. */
export function animeArtEnabled(): boolean {
  return read(ANIME_KEY) === "on";
}

export function setAnimeArtEnabled(on: boolean) {
  write(ANIME_KEY, on ? "on" : "off");
}

/** Catgirls, the only source there used to be, unless another was picked. */
export function animeArtSource(): AnimeSource {
  const saved = read(SOURCE_KEY);
  return ANIME_SOURCES.find((s) => s.value === saved)?.value ?? "neko";
}

export function setAnimeArtSource(source: AnimeSource) {
  write(SOURCE_KEY, source);
}

/** The Danbooru filters: tags pictures must have, or "-tag" for ones they mustn't. None: any picture. */
export function animeArtFilters(): string[] {
  const saved = read(SEARCH_KEY);
  if (!saved) return [];
  try {
    const list = JSON.parse(saved) as unknown;
    return Array.isArray(list) ? list.filter((t): t is string => typeof t === "string").slice(0, MAX_FILTERS) : [];
  } catch {
    return [saved]; // A single tag, as the search was first stored.
  }
}

export function setAnimeArtFilters(filters: string[]) {
  write(SEARCH_KEY, filters.length ? JSON.stringify(filters) : null);
}

const PROBLEM_EVENT = "termlab-anime-art-problem";
let problem: string | null = null;

/** Why the filters show no picture, for Settings; null when they do (or aren't in use). */
export function animeArtProblem(): string | null {
  return problem;
}

export function onAnimeArtProblem(listener: () => void): () => void {
  window.addEventListener(PROBLEM_EVENT, listener);
  return () => window.removeEventListener(PROBLEM_EVENT, listener);
}

function setProblem(next: string | null) {
  if (next === problem) return;
  problem = next;
  window.dispatchEvent(new Event(PROBLEM_EVENT));
}

/** Wait before trying again after `failures` failures in a row: 30 s, doubling up to 10 minutes. */
function retryDelay(failures: number): number {
  return Math.min(10 * 60_000, 30_000 * 2 ** Math.max(0, failures - 1));
}

/** After this many pictures in a row that wouldn't load, wait before trying another. */
const IMAGE_ERRORS_BEFORE_WAITING = 3;

/**
 * A random anime picture for the sidebar's empty space. While nothing can be shown (offline,
 * Danbooru not answering, pictures that won't load) the card is hidden and tries again later;
 * a failed "Show another" keeps the picture that's there.
 */
export function AnimeCard() {
  const [enabled, setEnabled] = useState(animeArtEnabled);
  const [source, setSource] = useState(animeArtSource);
  // As text, so an unchanged list is the same value.
  const [search, setSearch] = useState(() => JSON.stringify(animeArtFilters()));
  const [art, setArt] = useState<Art | null>(null);
  const [loaded, setLoaded] = useState(false);
  /** Why the last try showed nothing new: "no-match" isn't tried again until the filters change. */
  const [failure, setFailure] = useState<null | "error" | "no-match">(null);
  const failures = useRef(0);
  const busy = useRef(false);
  const shownUrl = useRef<string | null>(null);
  shownUrl.current = art?.url ?? null;

  const next = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    try {
      const filters = source === "danbooru" ? (JSON.parse(search) as string[]) : [];
      const pick = await ANIME_SOURCES.find((s) => s.value === source)!.fetch(filters);
      // A slower answer for a source or search that was since changed is dropped.
      if (animeArtSource() !== source || JSON.stringify(animeArtFilters()) !== search) return;
      // The same picture again would never "load" again: only a new one fades in.
      if (pick.url !== shownUrl.current) {
        setLoaded(false);
        setArt(pick);
      }
      setFailure(null);
      setProblem(null);
    } catch (e) {
      if (animeArtSource() !== source || JSON.stringify(animeArtFilters()) !== search) return;
      const noMatch = e instanceof NoMatch && search !== "[]";
      failures.current++;
      setFailure(noMatch ? "no-match" : "error");
      setProblem(noMatch ? "No pictures have all of these tags." : null);
    } finally {
      busy.current = false;
    }
  }, [source, search]);

  useEffect(() => {
    const onChange = () => {
      setEnabled(animeArtEnabled());
      setSource(animeArtSource());
      setSearch(JSON.stringify(animeArtFilters()));
    };
    window.addEventListener(CHANGE_EVENT, onChange);
    return () => window.removeEventListener(CHANGE_EVENT, onChange);
  }, []);

  // A new source or search shows its own picture straight away; turning the art back on tries again.
  useEffect(() => {
    setArt(null);
    setFailure(null);
    setProblem(null);
    failures.current = 0;
  }, [source, search, enabled]);

  useEffect(() => {
    if (enabled && !art && !failure) void next();
  }, [enabled, art, failure, next]);

  // Nothing to show after an error: try again later, or as soon as the network is back.
  useEffect(() => {
    if (!enabled || art || failure !== "error") return;
    const retry = () => setFailure(null);
    const timer = window.setTimeout(retry, retryDelay(failures.current));
    window.addEventListener("online", retry);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("online", retry);
    };
  }, [enabled, art, failure]);

  // A picture that won't load is swapped for another; a few in a row count as an error.
  const onImageError = () => {
    failures.current++;
    setArt(null);
    setFailure(failures.current >= IMAGE_ERRORS_BEFORE_WAITING ? "error" : null);
  };

  if (!enabled || !art) return null;

  return (
    <figure className="anime-card">
      <button className="anime-image" onClick={() => void next()} title="Show another" aria-label="Show another picture">
        <img
          key={art.url}
          src={art.url}
          alt={art.artist ? `Anime art by ${art.artist}` : "Anime art"}
          onLoad={() => {
            failures.current = 0;
            setLoaded(true);
          }}
          onError={onImageError}
          style={{ opacity: loaded ? 1 : 0 }}
        />
      </button>
      <figcaption>
        <span className="anime-credit">{art.artist ? `Art by ${art.artist}` : "Anime art"}</span>
        <button className="icon-btn small" aria-label="Show another picture" title="Show another" onClick={() => void next()}>
          <Icon name="refresh" />
        </button>
      </figcaption>
    </figure>
  );
}
