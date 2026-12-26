import { useEffect, useMemo, useRef, useState } from "react";
import { Check, X } from "lucide-react";
import {
  api,
  isDesktop,
  onEvent,
  type Host,
  type MCPSettings,
  type MCPSession,
  type AccountAction,
  type AccountStatus,
  type VaultStatus,
  type UpdateStatus,
  type Group,
  type Identity,
} from "./api";
import { clearTerminal, pushTerminalData } from "./terminalBus";
import type {
  AuthPrompt,
  LocalShell,
  Session,
  SplitGroup,
  SplitSide,
  Theme,
} from "./types";
import { errorText } from "./utils";
import { sessionTitle } from "./session";
import ConnectDialog from "./components/ConnectDialog";
import GroupDialog from "./components/GroupDialog";
import HostDialog from "./components/HostDialog";
import HostsView from "./components/HostsView";
import SessionTabs from "./components/SessionTabs";
import SessionWorkspace from "./components/SessionWorkspace";
import Sidebar from "./components/Sidebar";
import Topbar from "./components/Topbar";
import IdentitiesDialog from "./components/IdentitiesDialog";
import VaultDialog from "./components/VaultDialog";
import ConfirmDialog, { type Confirmation } from "./components/ConfirmDialog";
import SettingsPage from "./components/SettingsPage";
import { defaultSettings, SettingsContext, type AppSettings } from "./settings";
import { applyTheme, isTheme } from "./themes";
import "./App.css";

const initialTheme: Theme = (() => {
  try {
    const saved = (
      localStorage.getItem("shell-anywhere-theme") ??
      localStorage.getItem("shell-everywhere-theme")
    );
    return isTheme(saved) ? saved : "dark";
  } catch {
    return "dark";
  }
})();
applyTheme(initialTheme);

const emptyHost: Host = {
  id: "",
  name: "",
  address: "",
  port: 22,
  username: "root",
  authMethod: "password",
  keyPath: "",
  groupId: "",
  identityId: "",
  useGroupIdentity: false,
  workspaceId: "personal",
  favorite: false,
  savedPassword: false,
};

const emptyVault: VaultStatus = {
  enabled: false,
  protected: false,
  locked: false,
  busy: false,
  needsChoice: false,
  localHosts: 0,
  cloudHosts: 0,
  lastSynced: "",
  error: "",
};

type EditorContent =
  | { kind: "host"; host: Host }
  | { kind: "group"; group: Group | null }
  | { kind: "identities" };

type Editor = EditorContent & { key: number };

type Tabs = {
    sessions: Session[];
    splitGroups: SplitGroup[];
    activeSession: string | null;
    activeGroupId: string | null;
};

function removeTabs(tabs: Tabs, ids: Set<string>): Tabs {
    const sessions = tabs.sessions.filter((session) => !ids.has(session.id));
    const splitGroups = tabs.splitGroups.filter((group) =>
        !ids.has(group.firstId) && (!group.secondId || !ids.has(group.secondId))
    );
    const { activeSession, activeGroupId } = tabs;

    if (!activeSession || !ids.has(activeSession)) {
        const groupOpen = splitGroups.some((group) => group.id === activeGroupId);

        return { sessions, splitGroups, activeSession, activeGroupId: groupOpen ? activeGroupId : null };
    }

    const activeGroup = tabs.splitGroups.find((group) => group.id === activeGroupId);
    const partner = activeGroup?.firstId === activeSession ? activeGroup.secondId : activeGroup?.firstId;
    const nextId = partner && !ids.has(partner) ? partner : sessions[0]?.id;
    const nextGroup = nextId ? splitGroups.find((group) => group.firstId === nextId || group.secondId === nextId) : undefined;

    return { sessions, splitGroups, activeSession: nextId ?? null, activeGroupId: nextGroup?.id ?? null };
}

function disconnectedMCP(tabs: Tabs, host: Host) {
    return tabs.sessions.find((session) =>
        session.kind === 'ssh' && session.mcpClient && !session.connected &&
        session.host.id === host.id && session.host.workspaceId === host.workspaceId
    );
}

function openMCP(tabs: Tabs, { id, host, client }: MCPSession): Tabs {
    const next: Session = { id, kind: 'ssh', host, mcpClient: client, connected: true };
    const previous = disconnectedMCP(tabs, host);

    if (!previous) {
        return {
            ...tabs,
            sessions: [...tabs.sessions, next],
            activeSession: tabs.activeSession ?? id
        };
    }

    return {
        ...tabs,
        sessions: tabs.sessions.map((session) => session === previous ? next : session),
        activeSession: tabs.activeSession === previous.id ? id : tabs.activeSession,
        splitGroups: tabs.splitGroups.map((group) => {
            if (group.kind === 'sftp') {
                return group;
            }

            return {
                ...group,
                firstId: group.firstId === previous.id ? id : group.firstId,
                secondId: group.secondId === previous.id ? id : group.secondId
            };
        })
    };
}

function keepMCP(session: Session, settings: MCPSettings) {
    return session.kind === 'ssh' && settings.enabled && settings.keepTabUntilReconnect &&
        !settings.hiddenHosts.includes(`${session.host.workspaceId}/${session.host.id}`);
}

function App() {
  const [settings, setSettings] = useState<AppSettings>({ ...defaultSettings, theme: initialTheme });
  const theme = settings.theme;
  const [showSettings, setShowSettings] = useState(false);
  const [settingsReady, setSettingsReady] = useState(!isDesktop);
  const [settingsLoadError, setSettingsLoadError] = useState("");
  const [settingsLoadAttempt, setSettingsLoadAttempt] = useState(0);
  const [hosts, setHosts] = useState<Host[]>([]);
  const [groups, setGroups] = useState<Group[]>([]);
  const [tabs, setTabs] = useState<Tabs>({ sessions: [], splitGroups: [], activeSession: null, activeGroupId: null });
  const { sessions, splitGroups, activeSession, activeGroupId } = tabs;
  const [requests, setRequests] = useState<MCPSession[]>([]);
  const request = requests[0];
  const [draggedSessionId, setDraggedSessionId] = useState<string | null>(null);
  const [identities, setIdentities] = useState<Identity[]>([]);
  const [editor, setEditor] = useState<Editor | null>(null);
  const editorSequence = useRef(0);
  const [authPrompt, setAuthPrompt] = useState<AuthPrompt | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [connectingHostId, setConnectingHostId] = useState<string | null>(null);
  const [reconnectingSessionId, setReconnectingSessionId] = useState<
    string | null
  >(null);
  const [query, setQuery] = useState("");
  const [selectedGroup, setSelectedGroup] = useState("All hosts");
  const [toast, setToast] = useState("");
  const [account, setAccount] = useState<AccountStatus>({
    user_id: "",
    username: "",
    pending: false,
  });

  const [accountBusy, setAccountBusy] = useState(isDesktop);
  const [vault, setVault] = useState<VaultStatus>(emptyVault);
  const [showVault, setShowVault] = useState(false);
  const [update, setUpdate] = useState<UpdateStatus>({
    currentVersion: "",
    latestVersion: "",
    state: isDesktop ? "checking" : "unavailable",
  });
  const [updateBusy, setUpdateBusy] = useState(false);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const updateInFlight = useRef(false);
  const nextGroupId = useRef(0);
  const connectInFlight = useRef(false);
  const activeReconnectId = useRef<string | null>(null);
  const closedDuringReconnect = useRef(new Set<string>());
  const closedDuringConnect = useRef(new Map<string, string>());

  const setSessions = (update: (old: Session[]) => Session[]) => {
    setTabs((old) => ({ ...old, sessions: update(old.sessions) }));
  };

  const setSplitGroups = (update: (old: SplitGroup[]) => SplitGroup[]) => {
    setTabs((old) => ({ ...old, splitGroups: update(old.splitGroups) }));
  };

  useEffect(() => {
    if (!isDesktop) return;
    let stopped = false;
    void api.getSettings().then((saved) => {
      if (stopped) return;
      setSettings({ ...saved, theme: isTheme(saved.theme) ? saved.theme : initialTheme });
      setSettingsReady(true);
    }).catch((reason) => {
      if (!stopped) setSettingsLoadError(errorText(reason));
    });
    return () => { stopped = true; };
  }, [settingsLoadAttempt]);

  useEffect(() => {
    if (!isDesktop) return;
    let stopped = false;
    void api
      .getAppVersion()
      .then((version) => {
        if (!stopped)
          setUpdate((previous) => ({ ...previous, currentVersion: version }));
      })
      .catch(() => {});
    void api
      .getUpdateStatus()
      .then((status) => {
        if (!stopped) setUpdate(status);
      })
      .catch(() => {
        if (!stopped)
          setUpdate((previous) => ({ ...previous, state: "unavailable" }));
      });
    return () => {
      stopped = true;
    };
  }, []);

  useEffect(() => {
    applyTheme(theme);
    try {
      localStorage.setItem("shell-anywhere-theme", theme);
      localStorage.removeItem("shell-everywhere-theme");
    } catch {
      /* Storage may be unavailable in preview mode. */
    }
  }, [theme]);

  useEffect(() => {
    if (isDesktop) {
      api
        .getWorkspace()
        .then((workspace) => {
          setHosts(workspace.hosts);
          setGroups(workspace.groups);
          setIdentities(workspace.identities);
        })
        .catch((reason) => setToast(errorText(reason)));
    }
    const offMCPSettings = onEvent('mcp:settings', (data) => {
        const saved = data as MCPSettings;
        setTabs((old) => {
            const expired = old.sessions.filter((session) => session.mcpClient && !session.connected && !keepMCP(session, saved));

            return expired.length ? removeTabs(old, new Set(expired.map((session) => session.id))) : old;
        });
    });

    const offRequest = onEvent("mcp:request", (data) => setRequests((old) => [...old, data as MCPSession]));
    const offResolved = onEvent("mcp:resolved", (id) => setRequests((old) => old.filter((item) => item.id !== id)));
    const offOpened = onEvent("mcp:opened", (data) => {
      setTabs((old) => openMCP(old, data as MCPSession));
    });
    const offInput = onEvent("mcp:input", (id) => {
      setSessions((old) => old.map((session) => session.id === id
        ? { ...session, mcpInputs: (session.mcpInputs ?? 0) + 1 }
        : session));
    });
    const offOutput = onEvent("terminal:output", (data) => {
      const event = data as { sessionId: string; data: string };
      pushTerminalData(event.sessionId, event.data);
    });
    const offClosed = onEvent("terminal:closed", (data) => {
      const event = data as { sessionId: string; reason: string; keepTab?: boolean };
      if (connectInFlight.current) {
        closedDuringConnect.current.set(event.sessionId, event.reason);
      }
      setTabs((old) => {
          const session = old.sessions.find((item) => item.id === event.sessionId);

          if (!session || !session.connected) {
              return old;
          }

          if (session.mcpClient && !event.keepTab) {
              return removeTabs(old, new Set([session.id]));
          }

          const previous = session.mcpClient && session.kind === 'ssh' ? disconnectedMCP(old, session.host) : undefined;
          const tabs = previous ? removeTabs(old, new Set([previous.id])) : old;

          return {
              ...tabs,
              sessions: tabs.sessions.map((item) => item === session ? { ...item, connected: false, reason: event.reason } : item)
          };
      });
    });
    const offAccount = onEvent("account:changed", (data) => {
      setAccount(data as AccountStatus);
      setAccountBusy(false);
    });

    const offAccountError = onEvent("account:error", (data) => {
      setToast(String(data));
      setAccountBusy(false);
    });

    if (isDesktop) {
      api
        .getAccount()
        .then(setAccount)
        .catch((err) => setToast(errorText(err)))
        .finally(() => setAccountBusy(false));
    }

    return () => {
      offOutput();
      offMCPSettings();
      offRequest();
      offResolved();
      offOpened();
      offInput();
      offClosed();
      offAccount();
      offAccountError();
    };
  }, []);

  useEffect(() => {
    const offVault = onEvent("vault:changed", (data) =>
      setVault(data as VaultStatus),
    );
    const offSettings = onEvent("settings:changed", (data) => {
      const saved = data as AppSettings;
      setSettings({ ...saved, theme: isTheme(saved.theme) ? saved.theme : initialTheme });
      setSettingsReady(true);
    });
    const offHosts = onEvent("hosts:changed", () => {
      void api
        .getWorkspace()
        .then((workspace) => {
          const nextHosts = workspace.hosts;
          const nextGroups = workspace.groups;
          setIdentities(workspace.identities);
          setHosts(nextHosts);
          setGroups(nextGroups);
          setSessions((previous) =>
            previous.map((session) => {
              if (session.kind === "local" || session.mcpClient) return session;
              const host = nextHosts.find(
                (item) => item.id === session.host.id,
              );
              return host ? { ...session, host } : session;
            }),
          );
        })
        .catch((reason) => setToast(errorText(reason)));
    });

    return () => {
      offVault();
      offSettings();
      offHosts();
    };
  }, []);

  useEffect(() => {
    if (!account.user_id) return;

    let stopped = false;

    api
      .getVaultStatus()
      .then((status) => {
        if (stopped) return;
        setVault(status);
        if (!status.enabled || status.locked) setShowVault(true);
        if (status.enabled && !status.locked) {
          void api
            .syncVault()
            .then((next) => {
              if (!stopped) setVault(next);
            })
            .catch(() => {});
        }
      })
      .catch((reason) => {
        if (!stopped) setToast(errorText(reason));
      });

    return () => {
      stopped = true;
    };
  }, [account.user_id]);

  useEffect(() => {
    if (!toast) return;
    const timeout = setTimeout(() => setToast(""), 4500);
    return () => clearTimeout(timeout);
  }, [toast]);

  const filteredHosts = useMemo(
    () =>
      hosts
        .filter((host) => {
          const matchGroup =
            selectedGroup === "All hosts" ||
            (selectedGroup === "Favorites"
              ? host.favorite
              : host.groupId === selectedGroup);
          const text =
            `${host.name} ${host.address} ${host.username} ${groups.find((group) => group.id === host.groupId)?.name ?? ""}`.toLowerCase();
          return matchGroup && text.includes(query.toLowerCase());
        })
        .sort(
          (a, b) =>
            Number(b.favorite) - Number(a.favorite) ||
            a.name.localeCompare(b.name),
        ),
    [hosts, groups, selectedGroup, query],
  );
  const active = sessions.find((session) => session.id === activeSession);
  const activeGroup = splitGroups.find((group) => group.id === activeGroupId);
  const splitLabel = activeGroup
    ? [activeGroup.firstId, activeGroup.secondId]
        .map((id) => sessions.find((session) => session.id === id))
        .filter((session): session is Session => Boolean(session))
        .map(sessionTitle)
        .concat(
          activeGroup.kind === "sftp" ? [activeGroup.destinationName] : [],
        )
        .join(" + ")
    : "";

  const selectSession = (id: string | null) => {
    setTabs((old) => ({ ...old, activeSession: id, activeGroupId: null }));
  };

  const selectSplitGroup = (id: string) => {
    const group = splitGroups.find((item) => item.id === id);
    if (!group) return;
    const selected = group.kind !== "sftp" &&
        (activeSession === group.firstId || activeSession === group.secondId)
        ? activeSession
        : group.firstId;
    setTabs((old) => ({ ...old, activeSession: selected, activeGroupId: id }));
  };

  const unsplitGroup = (id: string) => {
    const group = splitGroups.find((item) => item.id === id);
    if (!group || group.kind === "sftp") return;
    setTabs((old) => ({
        ...old,
        splitGroups: old.splitGroups.filter((item) => item.id !== id),
        activeGroupId: old.activeGroupId === id ? null : old.activeGroupId
    }));
  };

  const closeTabs = (ids: Set<string>) => {
    for (const id of ids) {
      if (activeReconnectId.current === id) {
        closedDuringReconnect.current.add(id);
      }

      void api.disconnectSession(id).catch(() => {});
      clearTerminal(id);
    }

    setTabs((old) => removeTabs(old, ids));
  };

  const closeSplitGroup = (id: string) => {
    const group = splitGroups.find((item) => item.id === id);

    if (group) {
      closeTabs(new Set([group.firstId, group.secondId].filter((id): id is string => Boolean(id))));
    }
  };

  const splitSession = (draggedId: string, side: SplitSide) => {
    if (
      !activeSession ||
      activeGroupId ||
      draggedId === activeSession ||
      !sessions.some((session) => session.id === draggedId) ||
      sessions.some(
        (session) =>
          (session.id === draggedId || session.id === activeSession) &&
          session.kind === "sftp",
      ) ||
      splitGroups.some(
        (group) =>
          group.firstId === draggedId ||
          group.secondId === draggedId ||
          group.firstId === activeSession ||
          group.secondId === activeSession,
      )
    )
      return;
    const baseId = activeSession;
    const draggedFirst = side === "left" || side === "top";
    const id = String(++nextGroupId.current);
    const group: SplitGroup = {
        id,
        firstId: draggedFirst ? draggedId : baseId,
        secondId: draggedFirst ? baseId : draggedId,
        direction: side === 'left' || side === 'right' ? 'horizontal' : 'vertical',
        ratio: 50
    };
    setTabs((old) => ({
        ...old,
        splitGroups: [...old.splitGroups, group],
        activeSession: draggedId,
        activeGroupId: id
    }));
    setDraggedSessionId(null);
  };

  const startLocalShell = async (shell: LocalShell, shellName: string) => {
    try {
      const id = await api.startLocalShell(shell);
      setSessions((old) => [
        ...old,
        { id, kind: "local", shell, shellName, connected: true },
      ]);
      selectSession(id);
    } catch (err) {
      setToast(errorText(err));
    }
  };

  const connect = async (prompt: AuthPrompt) => {
    if (connectInFlight.current) return;
    connectInFlight.current = true;
    activeReconnectId.current = prompt.reconnectSessionId ?? null;
    closedDuringConnect.current.clear();
    setConnecting(true);
    setConnectingHostId(prompt.host.id);
    setReconnectingSessionId(prompt.reconnectSessionId ?? null);
    try {
      const result =
        prompt.mode === "sftp"
          ? prompt.reconnectSessionId
            ? await api.reconnectSFTP(
                prompt.reconnectSessionId,
                prompt.host.workspaceId,
                prompt.host.id,
                "",
                prompt.passphrase,
                prompt.confirmation,
              )
            : await api.connectSFTP(
                prompt.host.workspaceId,
                prompt.host.id,
                "",
                prompt.passphrase,
                prompt.confirmation,
              )
          : prompt.reconnectSessionId
            ? await api.reconnectHost(
                prompt.reconnectSessionId,
                prompt.host.id,
                "",
                prompt.passphrase,
                prompt.confirmation,
                prompt.host.workspaceId,
              )
            : await api.connectHost(
                prompt.host.id,
                "",
                prompt.passphrase,
                prompt.confirmation,
                prompt.host.workspaceId,
              );
      if (result.status === "passphrase_required") {
        setAuthPrompt(prompt);
      } else if (result.status === "host_key_unknown" || result.status === "host_key_mismatch") {
        setAuthPrompt({
          ...prompt,
          fingerprint: result.fingerprint,
          confirmation: result.confirmation,
          keyMismatch: result.status === "host_key_mismatch",
          previousFingerprints: result.previousFingerprints,
          keyType: result.keyType,
        });
      } else if (result.sessionId) {
        if (
          prompt.reconnectSessionId &&
          closedDuringReconnect.current.has(prompt.reconnectSessionId)
        ) {
          void api.disconnectSession(result.sessionId).catch(() => {});
          clearTerminal(result.sessionId);
          setAuthPrompt(null);
          return;
        }
        const closedReason = closedDuringConnect.current.get(result.sessionId);
        const connectedHost = prompt.host;
        if (prompt.reconnectSessionId) {
          const reconnectId = prompt.reconnectSessionId;
          setSessions((old) =>
            old.map((session) =>
              session.id === reconnectId && session.kind !== "local"
                ? {
                    ...session,
                    host: connectedHost,
                    connected: !closedReason,
                    reason: closedReason,
                  }
                : session,
            ),
          );
        } else {
          setSessions((old) => [
            ...old,
            {
              id: result.sessionId!,
              kind: prompt.mode ?? "ssh",
              host: connectedHost,
              connected: !closedReason,
              reason: closedReason,
            },
          ]);
          if (prompt.mode === "sftp") {
            const groupId = String(++nextGroupId.current);
            setSplitGroups((old) => [
              ...old,
              {
                id: groupId,
                kind: "sftp",
                firstId: result.sessionId!,
                direction: "horizontal",
                ratio: 50,
                destinationName: "Choose destination",
              },
            ]);
            setTabs((old) => ({ ...old, activeSession: result.sessionId!, activeGroupId: groupId }));
          } else {
            selectSession(result.sessionId);
          }
        }
        setAuthPrompt(null);
      }
    } catch (err) {
      setAuthPrompt(null);
      setToast(errorText(err));
    } finally {
      if (prompt.reconnectSessionId) {
        closedDuringReconnect.current.delete(prompt.reconnectSessionId);
      }
      activeReconnectId.current = null;
      closedDuringConnect.current.clear();
      connectInFlight.current = false;
      setConnecting(false);
      setConnectingHostId(null);
      setReconnectingSessionId(null);
    }
  };
  const startConnect = (host: Host, mode: "ssh" | "sftp" = "ssh") => {
    const prompt: AuthPrompt = { host, mode, passphrase: "" };
    void connect(prompt);
  };
  const startReconnect = (session: Session) => {
    if (
      session.kind === "local" ||
      session.connected ||
      connectInFlight.current
    )
      return;
    const host = hosts.find((item) => item.id === session.host.id);
    if (!host) {
      setToast("This host was deleted. Save it again to reconnect.");

      return;
    }
    const prompt: AuthPrompt = {
      host,
      reconnectSessionId: session.id,
      mode: session.kind,
      passphrase: "",
    };
    void connect(prompt);
  };
  const closeTab = (id: string) => {
    const fileGroup = splitGroups.find(
      (item) => item.kind === "sftp" && item.firstId === id,
    );
    if (fileGroup) {
      closeSplitGroup(fileGroup.id);
      return;
    }

    closeTabs(new Set([id]));
  };
  const saveHost = (host: Host, key?: number) => {
    setHosts((old) =>
      host.id && old.some((item) => item.id === host.id)
        ? old.map((item) => (item.id === host.id ? host : item))
        : [...old, host],
    );
    setEditor((current) => (current?.key === key ? null : current));
    setToast(host.name + " saved");
  };
  const refreshWorkspace = async () => {
    const workspace = await api.getWorkspace();
    setHosts(workspace.hosts);
    setGroups(workspace.groups);
    setIdentities(workspace.identities);
    setEditor((current) => {
      if (current?.kind !== "host" || !current.host.id) return current;
      const host = workspace.hosts.find((host) => host.id === current.host.id);
      return host ? { ...current, host } : current;
    });
    setSessions((old) =>
      old.map((session) => {
        if (session.kind === "local" || session.mcpClient) return session;
        const host = workspace.hosts.find(
          (host) => host.id === session.host.id,
        );
        return host ? { ...session, host } : session;
      }),
    );
  };
  const saveGroup = (group: Group, key: number) => {
    void refreshWorkspace().catch((reason) => setToast(errorText(reason)));
    setEditor((current) => (current?.key === key ? null : current));
    setSelectedGroup(group.id);
    selectSession(null);
    setToast(group.name + " saved");
  };
  const deleteGroup = (id: string) => {
    const name = groups.find((group) => group.id === id)?.name ?? "Group";
    const count = hosts.filter((host) => host.groupId === id).length;
    const description =
      count === 0
        ? "This group has no hosts"
        : `${count} ${count === 1 ? "host will" : "hosts will"} move to No group. Their credentials will stay available`;
    setConfirmation({
      title: `Delete “${name}”?`,
      description,
      confirmLabel: "Delete group",
      busyLabel: "Deleting…",
      danger: true,
      onConfirm: async () => {
        await api.deleteGroup(id);
        setGroups((old) => old.filter((group) => group.id !== id));
        setSelectedGroup("All hosts");
        setQuery("");
        setToast("Group deleted");
        await refreshWorkspace().catch((reason) =>
          setToast(`Group deleted, but hosts could not be refreshed: ${errorText(reason)}`),
        );
      },
    });
  };
  const openEditor = (content: EditorContent) => {
    setEditor({ ...content, key: ++editorSequence.current });
  };
  const closeEditor = (key: number) => {
    setEditor((current) => (current?.key === key ? null : current));
  };
  const editHost = (host: Host) => openEditor({ kind: "host", host });
  const newHost = () => {
    const group = groups.find((group) => group.id === selectedGroup);
    editHost({
      ...emptyHost,
      groupId: group?.id ?? "",
      useGroupIdentity: Boolean(group?.defaultIdentityId),
    });
  };
  const openGroup = (group: Group | null = null) =>
    openEditor({ kind: "group", group });
  const openIdentities = () => openEditor({ kind: "identities" });
  const deleteHost = (id: string) => {
    const host = hosts.find((item) => item.id === id);
    setConfirmation({
      title: `Delete “${host?.name ?? "this host"}”?`,
      description: "This removes the saved host. Active sessions will stay open",
      confirmLabel: "Delete host",
      busyLabel: "Deleting…",
      danger: true,
      onConfirm: async () => {
        await api.deleteHost(id);
        setHosts((old) => old.filter((host) => host.id !== id));
        setEditor((current) =>
          current?.kind === "host" && current.host.id === id ? null : current,
        );
        setToast("Host deleted");
      },
    });
  };

  const toggleFavorite = async (host: Host) => {
    try {
      saveHost(await api.saveHost({ ...host, favorite: !host.favorite }));
    } catch (err) {
      setToast(errorText(err));
    }
  };

  const accountAction = async (action: AccountAction) => {
    if (accountBusy) return;

    if (!isDesktop) {
      setToast("Open the desktop app to sign in with Oxee");
      return;
    }

    setAccountBusy(true);

    try {
      if (action === "login") {
        await api.beginLogin();
      } else if (action === "cancel") {
        await api.cancelLogin();
      } else {
        await api.logout();
      }

      setAccount(await api.getAccount());
    } catch (err) {
      setToast(errorText(err));
    } finally {
      setAccountBusy(false);
    }
  };

  const installUpdate = async () => {
    if (updateInFlight.current || update.state !== "update_available") return;
    updateInFlight.current = true;
    setUpdateBusy(true);
    try {
      await api.installUpdate();
    } finally {
      updateInFlight.current = false;
      setUpdateBusy(false);
    }
  };

  const saveSettings = async (next: AppSettings) => {
    const saved = isDesktop ? await api.saveSettings(next) : next;
    setSettings(saved);
    setToast("Settings saved");
  };

  return (
    <SettingsContext.Provider value={settings}>
    <div className={`app-shell${editor ? " has-editor" : ""}`}>
      <div className="workspace-shell" hidden={showSettings} inert={showSettings}>
      <Sidebar
        onIdentities={openIdentities}
        update={update}
        updateBusy={updateBusy}
        onUpdate={() => setConfirmation({
          title: `Update to v${update.latestVersion}?`,
          description: "Shell Anywhere will download and verify the installer, then close so you can finish installing the update. Active sessions and file transfers will end",
          confirmLabel: "Download & update",
          busyLabel: "Downloading update…",
          onConfirm: installUpdate,
        })}
        account={account}
        accountBusy={accountBusy}
        onAccountAction={(action) => void accountAction(action)}
        hosts={hosts}
        groups={groups}
        selectedGroup={selectedGroup}
        onNewGroup={() => openGroup()}
        onSelectGroup={(group) => {
          setSelectedGroup(group);
          selectSession(null);
        }}
      />
      <div className="main-area">
        <Topbar
          onSettings={() => setShowSettings(true)}
          account={account}
          accountBusy={accountBusy}
          onAccountAction={(action) => void accountAction(action)}
          label={
            activeGroup
              ? splitLabel
              : active
                ? sessionTitle(active)
                : (groups.find((group) => group.id === selectedGroup)?.name ??
                  selectedGroup)
          }
          onStartLocal={(shell, name) => void startLocalShell(shell, name)}
        />
        <SessionTabs
          sessions={sessions}
          activeSession={activeSession}
          activeGroupId={activeGroupId}
          onSelect={selectSession}
          onSelectGroup={selectSplitGroup}
          onClose={closeTab}
          onDragStart={setDraggedSessionId}
          onDragEnd={() => setDraggedSessionId(null)}
          groups={splitGroups}
          onUnsplitGroup={unsplitGroup}
          onCloseGroup={closeSplitGroup}
        />
        <main className="content">
          <HostsView
            hosts={hosts}
            filteredHosts={filteredHosts}
            selectedGroup={selectedGroup}
            groupName={
              groups.find((group) => group.id === selectedGroup)?.name ??
              selectedGroup
            }
            onEditGroup={() =>
              openGroup(
                groups.find((group) => group.id === selectedGroup) ?? null,
              )
            }
            isGroup={groups.some((group) => group.id === selectedGroup)}
            query={query}
            visible={!activeSession}
            onQueryChange={setQuery}
            onNewHost={newHost}
            onNewGroup={() => openGroup()}
            onDeleteGroup={(name) => void deleteGroup(name)}
            onConnect={startConnect}
            onFiles={(host) => startConnect(host, "sftp")}
            connectingHostId={connectingHostId}
            onEdit={editHost}
            onToggleFavorite={(host) => void toggleFavorite(host)}
          />
          <SessionWorkspace
            visible={!showSettings}
            sessions={sessions}
            hosts={hosts}
            activeSession={activeSession}
            split={activeGroup ?? null}
            draggedSessionId={draggedSessionId}
            theme={theme}
            reconnectingSessionId={reconnectingSessionId}
            onFocus={(id) => setTabs((old) => ({ ...old, activeSession: id }))}
            onEdit={editHost}
            onReconnect={startReconnect}
            onFileDestinationChange={(sessionId, name, destinationId) =>
              setSplitGroups((old) =>
                old.map((group) =>
                  group.kind === "sftp" && group.firstId === sessionId
                    ? {
                        ...group,
                        destinationName: name,
                        secondId: destinationId || undefined,
                      }
                    : group,
                ),
              )
            }
            onSplit={splitSession}
            onResize={(ratio) =>
              setSplitGroups((old) =>
                old.map((group) =>
                  group.id === activeGroupId ? { ...group, ratio } : group,
                ),
              )
            }
          />
        </main>
      </div>
      {editor?.kind === "host" && (
        <HostDialog
          key={editor.key}
          host={editor.host}
          identities={identities}
          onManageIdentities={openIdentities}
          groups={groups}
          onClose={() => closeEditor(editor.key)}
          onSaved={(host) => saveHost(host, editor.key)}
          onDelete={deleteHost}
        />
      )}
      {editor?.kind === "group" && (
        <GroupDialog
          key={editor.key}
          group={editor.group}
          identities={identities}
          onClose={() => closeEditor(editor.key)}
          onSaved={(group) => saveGroup(group, editor.key)}
        />
      )}
      {editor?.kind === "identities" && (
        <IdentitiesDialog
          key={editor.key}
          identities={identities}
          hosts={hosts}
          groups={groups}
          onChanged={refreshWorkspace}
          onClose={() => closeEditor(editor.key)}
        />
      )}
      </div>
      {showSettings && (
        <SettingsPage
          hosts={hosts}
          key={settingsReady ? "ready" : "loading"}
          settings={settings}
          ready={settingsReady}
          loadError={settingsLoadError}
          onRetry={() => {
            setSettingsLoadError("");
            setSettingsLoadAttempt((attempt) => attempt + 1);
          }}
          onSave={saveSettings}
          onClose={() => setShowSettings(false)}
          account={account}
          accountBusy={accountBusy}
          onAccountAction={(action) => void accountAction(action)}
          vault={vault}
          onSyncSettings={() => setShowVault(true)}
          suspended={Boolean((showVault && account.user_id) || authPrompt || confirmation || request)}
        />
      )}
      {showVault && account.user_id && (
        <VaultDialog
          status={vault}
          onChange={setVault}
          onClose={() => setShowVault(false)}
        />
      )}
      {authPrompt && (
        <ConnectDialog
          prompt={authPrompt}
          busy={connecting}
          onChange={setAuthPrompt}
          onConnect={() => void connect(authPrompt)}
          onClose={() => setAuthPrompt(null)}
        />
      )}
      {confirmation && (
        <ConfirmDialog {...confirmation} onClose={() => setConfirmation(null)} />
      )}
      {request && !confirmation && !authPrompt && !showVault && (
        <ConfirmDialog key={request.id} mcp
          title={`Allow SSH access to ${request.host.name}?`}
          description={`A local MCP client identifying itself as “${request.client}” wants to open ${request.host.username}@${request.host.address}:${request.host.port}. It can run commands and read output until this session ends. Only allow a request you initiated`}
          confirmLabel="Allow session" busyLabel="Approving…"
          onConfirm={() => api.resolveMCPRequest(request.id, true)}
          onClose={() => void api.resolveMCPRequest(request.id, false).catch((reason) => setToast(errorText(reason)))}
        />
      )}
      {toast && (
        <div className="toast">
          <Check size={16} /> {toast}
          <button onClick={() => setToast("")} aria-label="Dismiss">
            <X size={14} />
          </button>
        </div>
      )}
    </div>
    </SettingsContext.Provider>
  );
}

export default App;
