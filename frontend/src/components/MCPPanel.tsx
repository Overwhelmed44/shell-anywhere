import { useState } from "react";
import { Check, Copy, EyeOff, LoaderCircle, Plus, Server, ShieldCheck } from "lucide-react";
import type { Host, MCPSettings, MCPStatus } from "../api";
import { copyText } from "../clipboard";
import { errorText } from "../utils";
import "./MCP.css";

type Props = {
  status: MCPStatus;
  draft: MCPSettings;
  hosts: Host[];
  changed: boolean;
  onRegister: () => Promise<void>;
  onChange: (value: MCPSettings) => void;
};

const keyFor = (host: Host) => `${host.workspaceId}/${host.id}`;

export default function MCPPanel(props: Props) {
  const { status, draft, onChange } = props;
  const running = status.settings.enabled;
  const state = running === draft.enabled
    ? (running ? "Running" : "Off")
    : (running ? "Running until you save" : "Save to enable");
  return <section className="mcp-panel">
    <div className="mcp-title">
      <h3>MCP server</h3>
      <span role="status" className={running ? "running" : ""}>{state}</span>
    </div>
    <p className="settings-description">Let local AI clients use SSH through Shell Anywhere</p>
    <label className="settings-switch-row">
      <span><strong>Enable MCP</strong><small>{running
        ? "Turning this off ends all MCP sessions when you save"
        : "All hosts are visible by default. You can hide hosts before saving"}</small></span>
      <input type="checkbox" role="switch" checked={draft.enabled} onChange={(e) => onChange({ ...draft, enabled: e.target.checked })} />
    </label>
    {status.error && <div role="alert" className="form-error">{status.error}</div>}
    {draft.enabled && <MCPControls {...props} />}
  </section>;
}

function MCPControls({ status, draft, hosts, changed, onChange, onRegister }: Props) {
  const [format, setFormat] = useState<"Codex" | "JSON">("Codex");
  const [feedback, setFeedback] = useState("");
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState(false);
  const [registered, setRegistered] = useState(false);
  const [error, setError] = useState("");
  const hidden = new Set(draft.hiddenHosts);
  const count = hosts.filter((host) => hidden.has(keyFor(host))).length;
  const filtered = hosts.filter((host) =>
    `${host.name} ${host.username}@${host.address}`.toLowerCase().includes(query.trim().toLowerCase()));
  const path = status.executable;
  const quoted = path.includes("\\") ? path.replaceAll("'", "''") : path.replaceAll("'", "'\\''");
  const config = format === "Codex" ? `codex mcp add shell-anywhere -- '${quoted}' --mcp`
    : JSON.stringify({ mcpServers: { "shell-anywhere": { command: path, args: ["--mcp"] } } }, null, 2);
  const copy = async () => {
    try {
      await copyText(config);
      setFeedback("Copied");
    } catch {
      setFeedback("Copy failed");
    }
  };

  const register = async () => {
    setAdding(true);
    setError("");
    try {
      await onRegister();
      setRegistered(true);
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setAdding(false);
    }
  };
  return <>
    <label className='settings-switch-row'>
        <span>
            <strong>Keep the last MCP tab until reconnect</strong>
            <small>A new MCP session replaces the last disconnected tab for that host</small>
        </span>
        <input
            type='checkbox'
            role='switch'
            checked={draft.keepTabUntilReconnect ?? false}
            onChange={(event) => onChange({ ...draft, keepTabUntilReconnect: event.target.checked })}
        />
    </label>
    <label className="settings-switch-row">
      <span><strong>Auto-approve connections</strong><small>Skip the approval prompt for new MCP sessions on visible hosts</small></span>
      <input type="checkbox" role="switch" checked={draft.autoApprove} onChange={(e) => onChange({ ...draft, autoApprove: e.target.checked })} />
    </label>
    <div className="settings-note"><ShieldCheck size={18} /><p>
      {draft.autoApprove
        ? "Any local MCP client running as you can open a terminal on visible hosts with a trusted SSH key and saved credentials. It can run commands as the SSH user and send output to its model"
        : "You approve each new connection in Shell Anywhere. Once approved, the client can run commands as the SSH user and send terminal output to its model"}
    </p></div>
    <div className="mcp-section-heading"><h4>Hide hosts from AI</h4><span>{count} of {hosts.length} hidden</span></div>
    <p className="settings-hint">Check hosts to hide them and end their MCP sessions when you save. New hosts are visible by default</p>
    {hosts.length > 5 && <label className="field"><input type="search" aria-label="Filter hosts" placeholder="Find a host" value={query} onChange={(e) => setQuery(e.target.value)} /></label>}
    <div className="mcp-hosts">
      {filtered.map((host) => {
        const key = keyFor(host);
        return <label key={key}>
          {hidden.has(key) ? <EyeOff size={17} /> : <Server size={17} />}
          <span><strong>{host.name}</strong><small>{host.username}@{host.address}:{host.port}</small></span>
          <input type="checkbox" aria-label={`Hide ${host.name} from AI`} checked={hidden.has(key)} onChange={(e) => {
            if (e.target.checked) hidden.add(key);
            else hidden.delete(key);
            onChange({ ...draft, hiddenHosts: [...hidden] });
          }} />
        </label>;
      })}
      {!filtered.length && <p>{hosts.length ? "No matching hosts" : "No hosts in this workspace"}</p>}
    </div>
    <div className="mcp-connect">
      <div>
        <h4>Codex</h4>
        <p className="settings-hint" role="status">{registered
          ? 'Registered with Codex. The next tool call reconnects after you reopen Shell Anywhere'
          : "Register Shell Anywhere using the Codex CLI on this computer"}</p>
      </div>
      <button type="button" className="button primary" disabled={adding || registered} onClick={() => void register()}>
        {adding ? <LoaderCircle size={15} className="account-spinner" /> : registered ? <Check size={15} /> : <Plus size={15} />}
        {adding ? "Adding…" : registered ? "Added to Codex" : changed ? "Save MCP & add to Codex" : "Add to Codex"}
      </button>
    </div>
    {error && <div role="alert" className="form-error">{error}</div>}
    <div className="mcp-section-heading">
      <h4>Manual setup</h4>
      <div className="mcp-options">{(["Codex", "JSON"] as const).map((value) =>
        <button key={value} type="button" aria-pressed={format === value} onClick={() => { setFormat(value); setFeedback(""); }}>{value}</button>
      )}</div>
    </div>
    <div className="mcp-config">
      <pre>{config}</pre>
      <button type="button" onClick={() => void copy()} aria-label={feedback || "Copy configuration"} title={feedback || "Copy configuration"}>
        {feedback === "Copied" ? <Check size={16} /> : <Copy size={16} />}
      </button>
    </div>
    <p className="settings-hint" role="status">{feedback && <strong>{feedback} · </strong>}
      {format === "Codex" ? `Run this once in ${path.includes("\\") ? "PowerShell" : "your terminal"} with the Codex CLI installed` : "Add this stdio entry to your client’s MCP configuration"}. Keep Shell Anywhere open while using SSH
    </p>
  </>;
}
