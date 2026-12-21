// Settings › Sub-agents: Termlab's MCP server (`termlabd mcp`), through which an agent such
// as Claude Code starts other agents (OpenCode, Codex, Gemini, …) as its sub-agents and
// manages them. Each agent's own CLI adds or removes it (see mcp_clients.rs).

import { useEffect, useState, type ReactNode } from "react";
import { api, errorText, type AgentId, type McpSetup } from "./api";
import { useStore } from "./store";
import { Monogram } from "./ui";

/** Shell-quotes one argument for the commands shown to copy. */
function quote(arg: string): string {
  return /^[\w./:=@+-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function SubagentsSection({
  Group,
  Row,
}: {
  Group: (p: { title: string; note?: ReactNode; children: ReactNode }) => ReactNode;
  Row: (p: { title: ReactNode; desc?: ReactNode; labelId?: string; children?: ReactNode }) => ReactNode;
}) {
  const store = useStore();
  const [setup, setSetup] = useState<McpSetup | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<AgentId | null>(null);
  const toast = store.toast;

  useEffect(() => {
    let live = true;
    api.mcpSetup().then(
      (s) => live && setSetup(s),
      (e: unknown) => live && setLoadError(errorText(e)),
    );
    return () => {
      live = false;
    };
  }, []);

  async function set(agent: AgentId, on: boolean) {
    setBusy(agent);
    try {
      setSetup(await api.setMcp(agent, on));
    } catch (e) {
      toast(errorText(e));
    } finally {
      setBusy(null);
    }
  }

  const command = setup ? setup.command.map(quote).join(" ") : "";
  const copy = (text: string) => void navigator.clipboard?.writeText(text).catch(() => {});
  const name = (agent: AgentId) => store.agents?.find((a) => a.agent === agent)?.name ?? agent;

  return (
    <>
      <Group
        title="Let an agent run other agents"
        note={
          <>
            Adds Termlab's MCP server to the agent. It can then start OpenCode, Codex, Gemini or another Claude on a task,
            choose their model and permission mode (including full auto), wait for them, read their output, answer their
            permission prompts and stop them. Each one runs here as a normal session you can watch or take over, listed
            under the session that started it.
          </>
        }
      >
        {loadError ? (
          <Row title="Not available" desc={loadError} />
        ) : !setup ? (
          <Row title="Looking…" />
        ) : (
          setup.clients.map((c) => {
            const label = name(c.agent);
            return (
              <div key={c.agent} className="settings-row agent-row">
                <Monogram agent={c.agent} size={30} />
                <div className="settings-row-text">
                  <span className="settings-row-title">
                    <span className="agent-name">{label}</span>
                    {c.registered && !c.outdated && <span className="tag small done">Added</span>}
                    {c.outdated && <span className="tag small warn">Points to another Termlab</span>}
                  </span>
                  <span className="muted small">
                    {!c.installed
                      ? "Not installed"
                      : c.outdated
                        ? `Runs ${c.registeredCommand ?? "another copy"}. Add it again to use this one.`
                        : c.registered
                          ? `Its tools show as mcp__termlab__… in new ${label} sessions.`
                          : `Adds it for every ${label} session, in every project.`}
                  </span>
                </div>
                <div className="agent-install-actions">
                  {c.installed && (!c.registered || c.outdated) && (
                    <button className="btn small primary" disabled={busy !== null} onClick={() => void set(c.agent, true)}>
                      {busy === c.agent ? "Adding…" : c.outdated ? "Update" : "Add"}
                    </button>
                  )}
                  {c.installed && c.registered && (
                    <button className="btn small" disabled={busy !== null} onClick={() => void set(c.agent, false)}>
                      {busy === c.agent ? "Removing…" : "Remove"}
                    </button>
                  )}
                </div>
              </div>
            );
          })
        )}
      </Group>
      {setup && (
        <Group
          title="Other MCP clients"
          note="For OpenCode and other agents: add a local (stdio) MCP server named termlab that runs this command."
        >
          <Row title="Command" desc={<span className="mono">{command}</span>}>
            <button className="btn small" onClick={() => copy(command)}>
              Copy
            </button>
          </Row>
          <Row
            title="OpenCode"
            desc={
              <span className="mono">
                {`"mcp": { "termlab": { "type": "local", "command": ${JSON.stringify(setup.command)} } }`}
              </span>
            }
          >
            <button
              className="btn small"
              onClick={() => copy(`"mcp": { "termlab": { "type": "local", "command": ${JSON.stringify(setup.command)} } }`)}
            >
              Copy
            </button>
          </Row>
        </Group>
      )}
    </>
  );
}
