// Development only: when the UI runs in a plain browser (`npm run dev`, no Tauri), mock the
// daemon with sample data so screens can be checked visually. Never loaded inside the app.

import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import type { Channel } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import type { AgentId, AgentInfo, AgentInstall, Folder, LabelBook, Session, SystemSample } from "./api";

const now = Date.now();
let systemReadings = 0;
const systemHistory: SystemSample[] = [];
const min = 60_000;

const folders: Folder[] = [
  { id: 1, name: "billing-api", path: "/Users/demo/code/billing-api", addedAt: now, sortOrder: 0 },
  { id: 2, name: "web-dashboard", path: "/Users/demo/clients/northwind/web-dashboard", addedAt: now, sortOrder: 1 },
  { id: 3, name: "infra", path: "/Users/demo/work/platform/infra", addedAt: now, sortOrder: 2 },
];

const globalInstructions = { text: "", off: [] as string[], updatedAt: null as number | null };
const INSTRUCTION_FILES: [string, string, string[]][] = [
  ["claude", "/Users/demo/.claude/CLAUDE.md", ["claude", "opencode"]],
  ["codex", "/Users/demo/.codex/AGENTS.md", ["codex"]],
  ["gemini", "/Users/demo/.gemini/GEMINI.md", ["gemini", "antigravity"]],
  ["copilot", "/Users/demo/.copilot/copilot-instructions.md", ["copilot"]],
  ["qwen", "/Users/demo/.qwen/QWEN.md", ["qwen"]],
  ["amp", "/Users/demo/.config/amp/AGENTS.md", ["amp"]],
  ["droid", "/Users/demo/.factory/AGENTS.md", ["droid"]],
  ["goose", "/Users/demo/.config/goose/.goosehints", ["goose"]],
  ["vibe", "/Users/demo/.vibe/AGENTS.md", ["vibe"]],
  ["crush", "/Users/demo/.config/crush/CRUSH.md", ["crush"]],
  ["grok", "/Users/demo/.grok/AGENTS.md", ["grok"]],
];

const notes = new Map<string, { text: string; updatedAt: number | null }>([
  ["/Users/demo/code/billing-api", { text: "Staging: billing-staging.internal (VPN)\n\n- Retries move to the queue worker; keep the cron until 0042 is deployed\n- Invoice PDF templates are shared with web-dashboard", updatedAt: now - 3 * 3_600_000 }],
]);

function session(p: Partial<Session> & Pick<Session, "id" | "folderId" | "agent" | "title" | "status">): Session {
  return {
    model: null,
    permissionMode: "ask_first",
    isolation: "checkout",
    agentSessionId: "a41f0c2e-0000-0000-0000-00000000c9c2",
    exitCode: null,
    createdAt: now - 30 * min,
    lastActivityAt: now - 2 * min,
    billing: "subscription",
    startCommit: "abc123",
    transcriptPath: null,
    notify: true,
    onHold: false,
    origin: "termlab",
    live: true,
    preview: [],
    approval: null,
    usage: { contextTokens: 124_000, contextWindow: 1_000_000, totalTokens: 184_000, costUsd: null, model: "claude-opus-5-5" },
    contextPercent: 12,
    apiKeyVars: [],
    ...p,
  };
}

/** Stands in for a picture chosen in Settings → Terminal → Background image. */
async function samplePicture(): Promise<ArrayBuffer> {
  const canvas = new OffscreenCanvas(1600, 1000);
  const ctx = canvas.getContext("2d")!;
  const sky = ctx.createLinearGradient(0, 0, 0, 1000);
  sky.addColorStop(0, "#27408b");
  sky.addColorStop(0.6, "#e0708a");
  sky.addColorStop(1, "#ffd08a");
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, 1600, 1000);
  ctx.fillStyle = "#1b2a4a";
  ctx.beginPath();
  for (const [x, y] of [[0, 1000], [0, 700], [350, 380], [650, 720], [1050, 300], [1600, 760], [1600, 1000]]) ctx.lineTo(x, y);
  ctx.fill();
  return (await canvas.convertToBlob()).arrayBuffer();
}

const labelBook: LabelBook = {
  labels: [
    { id: 1, name: "Bug", color: "red" },
    { id: 2, name: "Client work", color: "blue" },
    { id: 3, name: "Waiting on review", color: "yellow" },
  ],
  sessions: { s1: [1, 3], s3: [2], s6: [3] },
};
const copyLabels = (): LabelBook => structuredClone(labelBook);

const sessions: Session[] = [
  session({
    id: "s1", folderId: 1, agent: "claude", title: "Move invoice retries to a queue worker", status: "needs_you",
    color: "purple",
    updateReady: true,
    subagents: [
      { id: "a1", name: "test-runner", description: "Run the billing test suite", model: "sonnet", running: true, startedAt: Date.now() - 190_000, lastActivityAt: Date.now() - 4_000 },
      { id: "a2", name: "Explore", description: "Find every caller of retryInvoice", model: "haiku", running: true, startedAt: Date.now() - 45_000, lastActivityAt: Date.now() - 1_000 },
      { id: "a3", name: "code-reviewer", description: "Review the queue worker diff", model: "opus", running: false, startedAt: Date.now() - 600_000, lastActivityAt: Date.now() - 240_000 },
    ],
    model: "opus",
    preview: ["● Write migrations/0042_retry_queue.sql", "● Bash npm test -- billing", "  ✓ 41 passed · 0 failed", "Do you want to proceed?"],
    approval: {
      kind: "permission",
      question: "Do you want to proceed?",
      detail: "$ psql -d billing_dev -f migrations/0042_retry_queue.sql",
      options: [
        { number: 1, label: "Yes", choice: "allow_once" },
        { number: 2, label: "Yes, and don't ask again for psql commands", choice: "allow_always" },
        { number: 3, label: "No", choice: "deny" },
      ],
    },
    contextPercent: 62,
  }),
  session({
    id: "s2", folderId: 1, agent: "codex", title: "Idempotency keys for webhook handlers", status: "running",
    subagents: [
      { id: "c1", name: "McClintock", description: "webhook signature audit", model: null, running: true, startedAt: Date.now() - 80_000, lastActivityAt: Date.now() - 2_000 },
    ],
    model: "gpt-6-sol", lastActivityAt: now,
    // Started by s1's Claude through Termlab's MCP server, as its sub-agent.
    parent: "s1",
    preview: ["• Edited src/db/idempotency.ts (+58)", "• Edited src/webhooks/handler.ts (+31 −12)", "• Running npm test -- webhooks", "  Working (12s • esc to interrupt)"],
    contextPercent: 38,
  }),
  session({
    id: "s3", folderId: 2, agent: "vibe", title: "Dark mode for settings pages", status: "running",
    preview: ["◆ write_file styles/tokens.css", "◆ search_replace billing/page.tsx (9 edits)", "◆ Checking contrast on 14 components…"],
    contextPercent: 54, billing: "api_key", apiKeyVars: ["MISTRAL_API_KEY"],
    usage: { contextTokens: 216_000, contextWindow: 400_000, totalTokens: 121_000, costUsd: 0.42, model: "mistral-large-4" },
  }),
  session({
    id: "s4", folderId: 2, agent: "claude", title: "Fix flaky checkout e2e test", status: "done", live: false,
    color: "green",
    exitCode: 0, lastActivityAt: now - 18 * min, preview: ["  ✓ 20 of 20 passed", "Done. Waits on the network response now."],
    contextPercent: 41,
  }),
  session({
    id: "s5", folderId: 2, agent: "antigravity", title: "Upgrade to React 19", status: "error", live: false,
    exitCode: 1, lastActivityAt: now - 25 * min, preview: ["  npm ERR! peer react@\"^18\" from react-beautiful-dnd", "✕ Process exited (code 1)"],
    contextPercent: 88, usage: null,
  }),
  session({
    id: "s6", folderId: 3, agent: "codex", title: "Split prod and staging Terraform state", status: "idle",
    updateAvailable: "0.172.0",
    lastActivityAt: now - 60 * min, preview: ["• Proposal: 3 steps using terraform state mv", "Waiting for your next message."],
    contextPercent: 22,
  }),
];

const mockInstalls: Partial<Record<AgentId, AgentInstall>> = {};
/** Agents the pretend Settings › Sub-agents has added Termlab's MCP server to. */
const mockMcp: Partial<Record<AgentId, boolean>> = { claude: true };

const agents: AgentInfo[] = [
  { agent: "claude", name: "Claude Code", binary: "claude", installed: { agent: "claude", path: "/Users/demo/.local/bin/claude", version: "2.1.322", loginBilling: "subscription" }, modelFlag: true, modelSuggestions: ["opus", "sonnet", "haiku", "fable"], canResume: true, canFork: true, hooks: true, verified: true, install: null, permissions: ["ask_first", "auto_edit", "full_auto"], initialPrompt: true, updateAvailable: null, updateCommand: "/Users/demo/.local/bin/claude update", uninstallCommand: "rm -f /Users/demo/.local/bin/claude && rm -rf /Users/demo/.local/share/claude" },
  { agent: "codex", name: "Codex", binary: "codex", installed: { agent: "codex", path: "/Users/demo/.local/bin/codex", version: "0.167.0", loginBilling: "subscription" }, modelFlag: true, modelSuggestions: ["gpt-6.1-sol", "gpt-6-astra"], canResume: true, canFork: true, hooks: true, verified: true, install: null, permissions: ["ask_first", "auto_edit", "full_auto"], initialPrompt: true, updateAvailable: "0.172.0", updateCommand: "npm install --global --prefix /Users/demo/.local @openai/codex@latest", uninstallCommand: "npm uninstall --global --prefix /Users/demo/.local @openai/codex" },
  { agent: "vibe", name: "Mistral Vibe", binary: "vibe", installed: { agent: "vibe", path: "/Users/demo/.local/bin/vibe", version: "3.0.3", loginBilling: "unknown" }, modelFlag: false, modelSuggestions: [], canResume: false, canFork: false, hooks: false, verified: true, install: null, permissions: ["ask_first", "auto_edit", "full_auto"], initialPrompt: true, updateAvailable: "3.2.0", updateCommand: "uv tool upgrade mistral-vibe", uninstallCommand: "uv tool uninstall mistral-vibe" },
  { agent: "antigravity", name: "Antigravity", binary: "agy", installed: { agent: "antigravity", path: "/Users/demo/.local/bin/agy", version: "1.5.6", loginBilling: "unknown" }, modelFlag: true, modelSuggestions: [], canResume: true, canFork: false, hooks: false, verified: true, install: null, permissions: ["ask_first", "auto_edit", "full_auto"], initialPrompt: true, updateAvailable: null, updateCommand: null, uninstallCommand: null },
  { agent: "opencode", name: "OpenCode", binary: "opencode", installed: { agent: "opencode", path: "/Users/demo/.opencode/bin/opencode", version: "1.3.3", loginBilling: "unknown" }, modelFlag: true, modelSuggestions: ["anthropic/claude-sonnet-5", "openai/gpt-6-sol"], canResume: true, canFork: true, hooks: false, verified: true, install: null, permissions: ["ask_first", "auto_edit", "full_auto"], initialPrompt: true, updateAvailable: "1.19.6", updateCommand: "/Users/demo/.opencode/bin/opencode upgrade", uninstallCommand: "rm -f /Users/demo/.opencode/bin/opencode" },
  { agent: "crush", name: "Crush", binary: "crush", installed: { agent: "crush", path: "/Users/demo/Library/Application Support/Flock/node-global/current/bin/crush", version: "0.104.0", loginBilling: "unknown" }, modelFlag: true, modelSuggestions: [], canResume: false, canFork: false, hooks: false, verified: false, install: null, permissions: ["ask_first", "full_auto"], initialPrompt: true, updateAvailable: null, updateCommand: "npm install --global --prefix '/Users/demo/Library/Application Support/Flock/node-global/22' @charmland/crush@latest", uninstallCommand: "npm uninstall --global --prefix '/Users/demo/Library/Application Support/Flock/node-global/22' @charmland/crush" },
  { agent: "gemini", name: "Gemini CLI", binary: "gemini", installed: null, modelFlag: true, modelSuggestions: [], canResume: true, canFork: false, hooks: false, verified: true, permissions: ["ask_first", "auto_edit", "full_auto"], initialPrompt: true, install: { command: "npm install -g @google/gemini-cli", url: "https://github.com/google-gemini/gemini-cli" }, updateAvailable: null, updateCommand: null, uninstallCommand: null },
  { agent: "copilot", name: "Copilot CLI", binary: "copilot", installed: null, modelFlag: true, modelSuggestions: [], canResume: true, canFork: false, hooks: false, verified: false, permissions: ["ask_first", "auto_edit", "full_auto"], initialPrompt: true, install: { command: "curl -fsSL https://gh.io/copilot-install | bash", url: "https://github.com/features/copilot/cli" }, updateAvailable: null, updateCommand: null, uninstallCommand: null },
  { agent: "aider", name: "Aider", binary: "aider", installed: null, modelFlag: true, modelSuggestions: [], canResume: false, canFork: false, hooks: false, verified: false, permissions: ["auto_edit"], initialPrompt: false, install: { command: "curl -LsSf https://aider.chat/install.sh | sh", url: "https://aider.chat" }, updateAvailable: null, updateCommand: null, uninstallCommand: null },
];

const DIFF = `diff --git a/src/billing/retry.ts b/src/billing/retry.ts
index 1111111..2222222 100644
--- a/src/billing/retry.ts
+++ b/src/billing/retry.ts
@@ -10,7 +10,7 @@ export async function scheduleRetry(id: string, attempt: number) {
   const backoff = computeBackoff(attempt);
   log.info("retrying invoice", { id, attempt });
-  setTimeout(() => retryInvoice(id), backoff);
+  await retryQueue.add("invoice", { id, attempt }, { delay: backoff });
   return backoff;
 }
`;

const SCREEN =
  "\x1bc\x1b[8;24;100t\x1b[1m› Move invoice retries off setTimeout into a queue-backed worker.\x1b[0m\r\n\r\n" +
  "\x1b[90m● Read src/billing/retry.ts (214 lines)\x1b[0m\r\n" +
  "\x1b[34m● Edit src/billing/retry.ts\x1b[0m\r\n" +
  "   \x1b[31m- setTimeout(() => retryInvoice(id), backoff(attempt))\x1b[0m\r\n" +
  "   \x1b[32m+ await retryQueue.add(\"invoice\", { id, attempt }, { delay: backoff(attempt) })\x1b[0m\r\n" +
  "\x1b[90m● Bash npm test -- billing\x1b[0m\r\n   \x1b[32m✓ 41 passed · 0 failed (3.8s)\x1b[0m\r\n\r\n" +
  "\x1b[33m Do you want to proceed?\x1b[0m\r\n ❯ 1. Yes\r\n   2. Yes, and don't ask again for psql commands\r\n   3. No\r\n";

const REMOTE_UNPAIRED = {
  state: "unpaired",
  serverUrl: null,
  machineName: null,
  accountName: null,
  plan: null,
  error: null,
  sessions: 0,
  viewers: 0,
  defaultMachineName: "Demo MacBook Pro",
};
let remote: Record<string, unknown> = { ...REMOTE_UNPAIRED };

/** The linked server's schedules and incoming webhooks for this computer (Settings › Schedules & webhooks). */
function mockTrigger(t: Record<string, unknown>): Record<string, unknown> {
  const kind = t.kind === "schedule" ? "schedule" : "webhook";
  const runs = [1, 2, 3].map((d) => {
    const at = new Date(Date.now() + d * 86_400_000);
    at.setHours(9, 0, 0, 0);
    return at.toISOString();
  });
  return {
    folder_id: 1, project: null, project_missing: false, project_template: "", label_ids: [], labels_template: "",
    create_labels: false, agent: "claude", permission: "ask_first", model: null, title: "", message: "", notify: true,
    enabled: true, last_call_at: null, preset: "", filter_template: "", filter_values: "", schedule: "", timezone: "",
    skip_busy: true, ...t, kind,
    url_hint: kind === "webhook" ? "https://remote.example.com/api/hooks/th_x7Kq…" : null,
    next_run_at: kind === "schedule" && t.enabled !== false ? runs[0] : null,
    next_runs: kind === "schedule" ? runs : [],
  };
}

let triggers = [
  mockTrigger({ id: 1, kind: "schedule", name: "Nightly dependency update", agent: "codex", permission: "auto_edit", schedule: "0 3 * * *", timezone: "Europe/Amsterdam", message: "Update the dependencies, run the tests, and open a pull request if they pass." }),
  mockTrigger({ id: 2, name: "Fix failed GitHub Actions runs", preset: "github-actions-failed", project_template: "{{body.repository.name}}", folder_id: null, filter_template: "{{headers.x-github-event}}/{{body.action}}/{{body.workflow_run.conclusion}}", filter_values: "workflow_run/completed/failure", last_call_at: new Date(Date.now() - 3_600_000).toISOString() }),
];

function mockRemoteCall(c: { method: string; path: string; body: Record<string, unknown> | null }) {
  const ok = (body: unknown, status = 200) => ({ status, body });
  const id = Number(c.path.split("/")[4]);
  if (c.path === "/api/machine/triggers" && c.method === "GET") return ok({ hooks: triggers, labels: {} });
  if (c.path === "/api/machine/triggers" && c.method === "POST") {
    const t = mockTrigger({ ...c.body, id: Math.max(0, ...triggers.map((x) => x.id as number)) + 1 });
    triggers = [t, ...triggers];
    return ok(t, 201);
  }
  if (c.path === "/api/machine/schedules/preview") {
    const s = String(c.body?.schedule ?? "");
    if (s.trim().split(/\s+/).length !== 5)
      return ok({ message: "A schedule has five parts: minute, hour, day of the month, month and day of the week (like 0 9 * * 1-5)." }, 422);
    return ok({ next_runs: mockTrigger({ kind: "schedule" }).next_runs });
  }
  if (c.path.endsWith("/calls"))
    return ok([
      { id: 2, ip: null, via: "schedule", status: "started", session_id: null, error: null, created_at: new Date(Date.now() - 7_200_000).toISOString() },
      { id: 1, ip: null, via: "schedule", status: "missed", session_id: null, error: "Missed the run at Mon 15 Dec 03:00: this computer was offline.", created_at: new Date(Date.now() - 90_000_000).toISOString() },
    ]);
  if (c.path.endsWith("/run")) return ok({ request_id: "hook-mock" }, 202);
  if (c.path.endsWith("/url") || c.path.endsWith("/roll")) return ok({ url: "https://remote.example.com/api/hooks/th_x7KqP2mVn8sLwR4tYb6cZ1dF0gHj" });
  if (c.method === "PATCH") {
    triggers = triggers.map((t) => (t.id === id ? mockTrigger({ ...t, ...c.body }) : t));
    return ok(triggers.find((t) => t.id === id));
  }
  if (c.method === "DELETE") {
    triggers = triggers.filter((t) => t.id !== id);
    return ok(null, 204);
  }
  return ok({ message: "Not found." }, 404);
}

export function install() {
  const envFiles = new Map<string, string>();
  mockWindows("main");
  mockIPC(
    (cmd, args) => {
      const a = (args ?? {}) as Record<string, unknown>;
      if (cmd === "read_project_env") return envFiles.get(a.cwd as string) ?? null;
      if (cmd === "save_project_env") {
        if ((envFiles.get(a.cwd as string) ?? null) !== a.original) throw "The .env file changed on disk. Reopen it before saving.";
        envFiles.set(a.cwd as string, a.content as string);
        return null;
      }
      if (cmd === "plugin:app|version") return "0.1.0";
      if (cmd === "update_check") return { supported: true, currentVersion: "0.1.0", version: "0.2.0", notes: null };
      if (cmd === "update_install") return new Promise((resolve) => setTimeout(() => resolve(null), 3000));
      if (cmd === "daemon_status") return { connected: true, message: null, outdated: false };
      if (cmd === "restart_daemon") return null;
      if (cmd === "attach_session") {
        const ch = a.onOutput as Channel<ArrayBuffer>;
        setTimeout(() => ch.onmessage(new TextEncoder().encode(SCREEN).buffer as ArrayBuffer), 50);
        return { exited: null };
      }
      if (cmd === "detach_session" || cmd === "open_in_terminal" || cmd === "youtube_live_video") return null;
      if (cmd === "system_volume") return 24;
      if (cmd === "system_stats") {
        // The same every run, for the screenshots: starts at 34, 61 and 12%.
        const t = systemReadings++;
        const wave = (size: number, speed: number) => size * Math.sin(t / speed) * Math.cos(t / (speed * 2.7));
        systemHistory.push({ at: Date.now(), cpuPercent: 34 + wave(30, 4), memoryUsed: (19.4 + wave(3, 15)) * 1024 ** 3, gpuPercent: 12 + wave(11, 6) });
        return {
          memoryTotal: 32 * 1024 ** 3, history: systemHistory.slice(-135),
          sessions: a.sessions ? [
            { id: "s1", cpuPercent: 3.2, memory: 612 * 1024 ** 2, processes: 5 },
            { id: "s2", cpuPercent: 18.6, memory: 1.7 * 1024 ** 3, processes: 14 },
            { id: "s3", cpuPercent: 0.4, memory: 188 * 1024 ** 2, processes: 2 },
            { id: "s6", cpuPercent: 0, memory: 243 * 1024 ** 2, processes: 3 },
          ] : null,
        };
      }
      // The real Danbooru, asked from the browser (the app asks it natively).
      if (cmd === "danbooru_posts") {
        const tags = [`rating:g score:>${a.minScore}`, ...(a.tags as string[])].join(" ");
        const q = new URLSearchParams({ tags, limit: String(a.limit), page: a.page as string });
        return fetch(`https://danbooru.donmai.us/posts.json?${q}`).then((r) => r.text());
      }
      if (cmd === "danbooru_autocomplete") {
        const q = new URLSearchParams({ "search[query]": a.query as string, "search[type]": "tag_query", limit: "8" });
        return fetch(`https://danbooru.donmai.us/autocomplete.json?${q}`).then((r) => r.text());
      }
      if (cmd === "station_events") return [];
      if (cmd.startsWith("station_")) return null;
      if (cmd.startsWith("music_") || cmd === "open_external" || cmd === "open_transcript_link" || cmd === "set_system_volume") return null;
      if (cmd.startsWith("plugin:notification")) return true;
      if (cmd === "global_instructions" || cmd === "save_global_instructions" || cmd === "apply_global_instructions") {
        if (cmd === "save_global_instructions") {
          const text = a.text as string;
          if (text.trim() !== globalInstructions.text.trim()) globalInstructions.updatedAt = Date.now();
          globalInstructions.text = text;
          globalInstructions.off = a.off as string[];
        }
        const installed = a.installed as string[];
        const { text, off, updatedAt } = globalInstructions;
        return {
          text,
          updatedAt,
          files: INSTRUCTION_FILES.map(([id, path, agents]) => {
            const on = !off.includes(id);
            const isInstalled = agents.some((x) => installed.includes(x));
            return { id, path, agents, on, state: isInstalled ? "in_sync" : "not_installed", error: null };
          }),
        };
      }
      if (cmd === "read_project_notes") return notes.get(a.project as string) ?? { text: "", updatedAt: null };
      if (cmd === "save_project_notes") {
        const text = a.text as string;
        const saved = text.trim() ? { text, updatedAt: Date.now() } : { text: "", updatedAt: null };
        notes.set(a.project as string, saved);
        return saved;
      }
      if (cmd === "background_image") return new ArrayBuffer(0);
      if (cmd === "set_background_image") return samplePicture();
      if (cmd === "remove_background_image") return null;
      if (cmd === "plugin:dialog|open" && !(a.options as { directory?: boolean }).directory) return "/Users/demo/Pictures/mountains.png";
      if (cmd === "read_labels") return copyLabels();
      if (cmd === "save_label") {
        const name = (a.name as string).trim().replace(/\s+/g, " ");
        const taken = labelBook.labels.find((l) => l.id !== a.id && l.name.toLowerCase() === name.toLowerCase());
        if (taken) throw `There's already a label named “${taken.name}”.`;
        let label = labelBook.labels.find((l) => l.id === a.id);
        if (label) Object.assign(label, { name, color: a.color as string });
        else {
          label = { id: Math.max(0, ...labelBook.labels.map((l) => l.id)) + 1, name, color: a.color as string };
          labelBook.labels.push(label);
        }
        return { label: { ...label }, book: copyLabels() };
      }
      if (cmd === "delete_label") {
        labelBook.labels = labelBook.labels.filter((l) => l.id !== a.id);
        for (const [session, ids] of Object.entries(labelBook.sessions)) {
          const kept = ids.filter((id) => id !== a.id);
          if (kept.length > 0) labelBook.sessions[session] = kept;
          else delete labelBook.sessions[session];
        }
        return copyLabels();
      }
      if (cmd === "set_session_labels") {
        const kept = labelBook.labels.map((l) => l.id).filter((id) => (a.labels as number[]).includes(id));
        if (kept.length > 0) labelBook.sessions[a.session as string] = kept;
        else delete labelBook.sessions[a.session as string];
        return copyLabels();
      }
      if (cmd !== "daemon_call") return null;
      const req = a.request as { method: string; params?: Record<string, unknown> };
      const id = req.params?.id as string | undefined;
      switch (req.method) {
        case "remoteStatus": return { ...remote };
        case "remotePair": {
          const r = req.params?.request as { serverUrl: string; code: string; machineName: string };
          if (r.code.replace(/[^A-Z0-9]/gi, "").length !== 8) throw "This pairing code is not valid or has expired.";
          remote = { ...remote, state: "connected", serverUrl: r.serverUrl, machineName: r.machineName, accountName: "My Termlab Server", plan: null, sessions: 6, viewers: 0 };
          return { ...remote };
        }
        case "remoteCall":
          return mockRemoteCall(req.params?.call as { method: string; path: string; body: Record<string, unknown> | null });
        case "remoteUnpair":
          remote = { ...REMOTE_UNPAIRED };
          return { ...remote };
        case "listFolders": return [...folders];
        case "moveFolder": {
          const source = folders.findIndex((f) => f.id === req.params?.id);
          const before = req.params?.before;
          if (source < 0 || (before !== null && !folders.some((f) => f.id === before))) throw "Project no longer exists";
          if (before === req.params?.id) return null;
          const [folder] = folders.splice(source, 1);
          const target = before === null ? folders.length : folders.findIndex((f) => f.id === before);
          folders.splice(target, 0, folder);
          folders.forEach((f, i) => { f.sortOrder = i; });
          return null;
        }
        case "listSessions": return sessions;
        case "setOnHold": {
          const s = sessions.find((s) => s.id === id);
          if (!s) throw "Session not found";
          s.onHold = req.params?.onHold as boolean;
          return null;
        }
        case "session": {
          const session = sessions.find((s) => s.id === id);
          if (!session) throw "Session not found";
          return { ...session };
        }
        case "respawn": return null;
        case "updateAgent": {
          const session = sessions.find((s) => s.id === id);
          if (!session) throw "Session not found";
          const installed = session.updateAvailable ?? null;
          return new Promise((resolve) =>
            setTimeout(() => {
              session.updateAvailable = null;
              resolve(installed);
            }, 1200),
          );
        }
        case "stop":
        case "restart": {
          const session = sessions.find((s) => s.id === id);
          if (!session) throw "Session not found";
          session.live = req.method === "restart";
          session.status = session.live ? "running" : "done";
          session.exitCode = session.live ? null : 0;
          // A restarted session runs the installed version.
          session.updateReady = false;
          if (req.method === "stop") void emit("core-event", { type: "sessionUpdated", session: { ...session } });
          return req.method === "restart" ? { ...session } : null;
        }
        case "delete": {
          const at = sessions.findIndex((s) => s.id === id);
          if (at < 0) throw "Session not found";
          sessions.splice(at, 1);
          void emit("core-event", { type: "sessionRemoved", id });
          return null;
        }
        case "agents": case "refreshAgents": return agents;
        case "mcpSetup": case "setMcp": {
          if (req.method === "setMcp") {
            const { agent, on } = req.params as { agent: AgentId; on: boolean };
            mockMcp[agent] = on;
          }
          const command = ["/Applications/Termlab.app/Contents/MacOS/termlabd", "mcp"];
          return {
            command,
            clients: (["claude", "codex", "gemini"] as AgentId[]).map((agent) => ({
              agent,
              installed: agents.some((a) => a.agent === agent && a.installed),
              registered: !!mockMcp[agent],
              registeredCommand: mockMcp[agent] ? command.join(" ") : null,
              outdated: false,
            })),
          };
        }
        // A pretend install: Gemini succeeds after a few seconds, anything else fails.
        case "installAgent": {
          const agent = req.params?.agent as AgentId;
          const info = agents.find((a) => a.agent === agent)!;
          const run: AgentInstall = { agent, action: "install", command: info.install!.command!, state: "running", output: "", startedAt: Date.now(), finishedAt: null };
          mockInstalls[agent] = run;
          let step = 0;
          const tick = setInterval(() => {
            step += 1;
            const r = mockInstalls[agent]!;
            // Gemini's is npm: silent until it's done.
            if (agent !== "gemini") r.output += `fetching packages… ${step * 25}%\n`;
            if (step < 4) return;
            clearInterval(tick);
            if (agent === "gemini") {
              r.state = "done";
              r.output += "added 1 package in 3s\n";
              info.installed = { agent, path: "/Users/demo/.local/bin/gemini", version: "0.68.0", loginBilling: "unknown" };
              info.updateCommand = "npm install --global --prefix /Users/demo/.local @google/gemini-cli@latest";
              info.uninstallCommand = "npm uninstall --global --prefix /Users/demo/.local @google/gemini-cli";
            } else {
              r.state = "failed";
              r.output += "npm ERR! code EACCES\nnpm ERR! permission denied, mkdir '/usr/local/lib/node_modules'\n";
            }
            r.finishedAt = Date.now();
          }, 700);
          return { ...run };
        }
        case "checkAgentUpdates": return agents;
        // A pretend update (OpenCode, Vibe: works) or uninstall (works; Codex's fails).
        case "upgradeAgent": case "uninstallAgent": {
          const agent = req.params?.agent as AgentId;
          const info = agents.find((a) => a.agent === agent)!;
          const uninstall = req.method === "uninstallAgent";
          const run: AgentInstall = {
            agent, action: uninstall ? "uninstall" : "update",
            command: (uninstall ? info.uninstallCommand : info.updateCommand)!,
            state: "running", output: "", startedAt: Date.now(), finishedAt: null,
          };
          mockInstalls[agent] = run;
          setTimeout(() => {
            const r = mockInstalls[agent]!;
            if (uninstall && agent === "codex") {
              r.state = "failed";
              r.output = "npm ERR! code EACCES\nnpm ERR! permission denied, rmdir '/Users/demo/.local/lib/node_modules/@openai/codex'\n";
            } else if (uninstall) {
              r.state = "done";
              r.output = "removed\n";
              info.installed = null;
              info.updateAvailable = info.updateCommand = info.uninstallCommand = null;
              info.install ??= { command: `npm install -g ${info.binary}`, url: "https://example.com" };
            } else {
              r.state = "done";
              r.output = `updated to ${info.updateAvailable ?? "the newest version"}\n`;
              if (info.installed && info.updateAvailable) info.installed.version = info.updateAvailable;
              info.updateAvailable = null;
            }
            r.finishedAt = Date.now();
          }, 2500);
          return { ...run };
        }
        case "agentInstalls": return Object.values(mockInstalls).map((r) => ({ ...r }));
        case "planUsage": case "refreshPlanUsage": return [
          {
            agent: "claude", connected: true, plan: "max", note: null,
            updatedAt: Date.now() - 95_000,
            windows: [
              { id: "seven_day", label: null, usedPercentage: 66, resetsAt: Date.now() + 26 * 3_600_000 },
              { id: "seven_day:Fable", label: "Current week (Fable)", usedPercentage: 29, resetsAt: Date.now() + 26 * 3_600_000 },
            ],
          },
          {
            agent: "codex", connected: true, plan: "prolite", note: null,
            updatedAt: Date.now() - 40_000,
            windows: [{ id: "seven_day", label: null, usedPercentage: 0, resetsAt: Date.now() + 7 * 24 * 3_600_000 }],
          },
          {
            agent: "vibe", connected: true, plan: "Pro", updatedAt: Date.now() - 30_000, note: null,
            windows: [{ id: "month", label: "Current month", usedPercentage: 4, resetsAt: Date.now() + 14 * 24 * 3_600_000 }],
          },
          {
            agent: "antigravity", connected: false, plan: null, updatedAt: Date.now() - 30_000, windows: [],
            note: "Not signed in. Start Antigravity once and sign in to connect.",
          },
        ];
        case "viewSubagent": return null;
        case "subagentTimeline": return [
          { at: Date.now() - 180_000, kind: "prompt", text: "Run the billing test suite and report any failures." },
          { at: Date.now() - 170_000, kind: "tool", text: "$ npm test -- billing" },
          { at: Date.now() - 60_000, kind: "tool", text: "Read src/billing/retry.test.ts" },
          { at: Date.now() - 20_000, kind: "message", text: "41 passed, 0 failed. The retry queue tests cover the new worker." },
        ];
        case "details": {
          const s = sessions.find((x) => x.id === id);
          return {
            cwd: folders[0].path, branch: "feat/retry-queue",
            files: [
              { path: "src/billing/retry.ts", added: 48, deleted: 71, untracked: false },
              { path: "src/workers/invoice-retry.worker.ts", added: 112, deleted: 0, untracked: true },
              { path: "migrations/0042_retry_queue.sql", added: 24, deleted: 0, untracked: true },
            ],
            usage: s?.usage ?? null, contextPercent: s?.contextPercent ?? null,
            resumeCommand: "cd ~/code/billing-api && claude --resume a41f…c9c2", canFork: true, canResume: true,
          };
        }
        case "diff": return DIFF;
        case "timeline": return [
          { at: now - 9 * min, kind: "prompt", text: "Move invoice retries off setTimeout into a queue-backed worker." },
          { at: now - 8 * min, kind: "tool", text: "Read src/billing/retry.ts" },
          { at: now - 6 * min, kind: "tool", text: "$ npm test -- billing" },
          { at: now - 2 * min, kind: "hook", text: "PermissionRequest: Asked permission: $ psql -d billing_dev -f migrations/0042_retry_queue.sql" },
        ];
        case "discover": {
          const base = [
            { agent: "claude", agentSessionId: "x1", title: "Add rate limiting to public API", cwd: folders[0].path, lastActivityAt: now - 20 * 60 * min, path: "", folderId: 1, termlabSession: null, runningElsewhere: false },
            { agent: "codex", agentSessionId: "x2", title: "Terraform state split proposal", cwd: folders[2].path, lastActivityAt: now - 3 * 60 * min, path: "", folderId: 3, termlabSession: null, runningElsewhere: false },
          ];
          if (!req.params?.everywhere) return base;
          return [
            ...base,
            { agent: "claude", agentSessionId: "x3", title: "Customer sync integration", cwd: "/Users/demo/code/crm-sync", lastActivityAt: now - 2 * 60 * min, path: "", folderId: null, termlabSession: null, runningElsewhere: true },
            { agent: "vibe", agentSessionId: "x4", title: "Hi", cwd: "/Users/demo/Documents/aitest", lastActivityAt: now - 40 * 24 * 60 * min, path: "", folderId: null, termlabSession: null, runningElsewhere: false },
          ];
        }
        case "external": return [
          { agent: "claude", agentSessionId: "x3", shortId: "a1b2c3d4", name: "crm-sync", cwd: "/Users/demo/code/crm-sync", kind: "background", status: "needs_you", startedAt: now - 60 * min, folderId: null, attachable: true, termlabSession: null },
          { agent: "claude", agentSessionId: "x5", shortId: "e5f6a7b8", name: "server-management", cwd: "/Users/demo/work/server-management", kind: "interactive", status: "running", startedAt: now - 30 * min, folderId: null, attachable: false, termlabSession: null },
        ];
        case "import": return { imported: 2, alreadyPresent: 0, foldersAdded: 2, skipped: 0 };
        case "previewCommand": return "cd /Users/demo/code/billing-api && claude --session-id 3f2c…e1 --permission-mode manual --settings '/Users/demo/Library/Application Support/dev.termlab.Termlab/hooks/claude-settings.json'";
        case "handoffMessage": return "You're taking over a task that Claude Code was working on in this folder.\n\nGoal: Move invoice retries to a queue worker\n\nFiles changed so far:\n- src/billing/retry.ts (+48 -71)";
        default: return null;
      }
    },
    { shouldMockEvents: true },
  );
}
