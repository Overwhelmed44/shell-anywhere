import { Call, Events } from "@wailsio/runtime";
import type { LocalShell } from "./types";
import type { ServerMetrics } from "./serverMetrics";
import type { AppSettings } from "./settings";
import type { DockerOverview, DockerDetails, DockerLogs, DockerAction } from "./docker";

export type LocalShellOption = { id: LocalShell; name: string };
export type MCPSettings = {
    enabled: boolean;
    autoApprove: boolean;
    keepTabUntilReconnect: boolean;
    hiddenHosts: string[];
};
export type MCPStatus = { settings: MCPSettings; executable: string; error: string };
export type MCPSession = { id: string; host: Host; client: string };

export type Host = {
  id: string;
  name: string;
  address: string;
  port: number;
  username: string;
  authMethod: "password" | "key";
  keyPath: string;
  groupId: string;
  identityId: string;
  useGroupIdentity: boolean;
  workspaceId: string;
  favorite: boolean;
  savedPassword: boolean;
};

export type Group = { id: string; name: string; defaultIdentityId: string };

export type Identity = {
  id: string;
  name: string;
  username: string;
  authMethod: "password" | "key";
  keyPath: string;
  savedPassword: boolean;
};

export type WorkspaceView = {
  id: string;
  name: string;
  hosts: Host[];
  groups: Group[];
  identities: Identity[];
};

export type ConnectResult = {
  status: "connected" | "host_key_unknown" | "host_key_mismatch" | "passphrase_required";
  sessionId?: string;
  fingerprint?: string;
  confirmation?: string;
  previousFingerprints?: string[];
  keyType?: string;
};

export type FileEntry = {
  name: string;
  path: string;
  directory: boolean;
  symlink: boolean;
  size: number;
  modified: number;
};

export type FileListing = {
  path: string;
  parent: string;
  entries: FileEntry[];
};

export type FileStorage = { available: boolean; total: number; free: number };

export type FileTransferProgress = {
  sessionId: string;
  id: string;
  direction: "upload" | "download" | "copy";
  phase: string;
  current: string;
  copied: number;
  total: number;
  files: number;
  completed: number;
};

export type FileTransferResult = { status: string; conflicts: string[] };

export type AccountStatus = {
  user_id: string;
  username: string;
  pending: boolean;
};

export type AccountAction = "login" | "cancel" | "logout";

export type UpdateStatus = {
  error?: string;
  currentVersion: string;
  latestVersion: string;
  state:
    | "checking"
    | "up_to_date"
    | "update_available"
    | "no_release"
    | "unavailable";
};

export type VaultStatus = {
  enabled: boolean;
  protected: boolean;
  locked: boolean;
  busy: boolean;
  needsChoice: boolean;
  localHosts: number;
  cloudHosts: number;
  lastSynced: string;
  error: string;
};

type Backend = {
  GetMCPSettings(): Promise<MCPStatus>;
  SaveMCPSettings(settings: MCPSettings): Promise<void>;
  RegisterCodexMCP(): Promise<void>;
  ResolveMCPRequest(id: string, allow: boolean): Promise<void>;
  GetSettings(): Promise<AppSettings>;
  SaveSettings(settings: AppSettings): Promise<AppSettings>;
  OpenExternalLink(url: string): Promise<void>;
  ConnectSFTP(
    workspaceId: string,
    hostId: string,
    password: string,
    passphrase: string,
    fingerprint: string,
  ): Promise<ConnectResult>;
  ReconnectSFTP(
    sessionId: string,
    workspaceId: string,
    hostId: string,
    password: string,
    passphrase: string,
    fingerprint: string,
  ): Promise<ConnectResult>;
  ListLocalFiles(path: string): Promise<FileListing>;
  GetFileStorage(sessionId: string, path: string): Promise<FileStorage>;
  ListSFTPFiles(sessionId: string, path: string): Promise<FileListing>;
  ChooseLocalFolder(): Promise<string | null>;
  ChooseUploadFiles(): Promise<string[] | null>;
  CreateFileFolder(
    sessionId: string,
    side: string,
    parent: string,
    name: string,
  ): Promise<void>;
  TransferSFTP(
    sessionId: string,
    id: string,
    direction: string,
    sources: string[],
    target: string,
    overwrite: boolean,
    peerSessionId: string,
  ): Promise<FileTransferResult>;
  CancelSFTPTransfer(sessionId: string, id: string): Promise<void>;
  GetAppVersion(): Promise<string>;
  GetUpdateStatus(): Promise<UpdateStatus>;
  InstallUpdate(): Promise<void>;
  GetAccount(): Promise<AccountStatus>;
  BeginLogin(): Promise<void>;
  CancelLogin(): Promise<void>;
  Logout(): Promise<void>;
  GetVaultStatus(): Promise<VaultStatus>;
  ConfigureVaultSync(password: string, direction: string): Promise<VaultStatus>;
  SyncVault(): Promise<VaultStatus>;
  PauseVaultSync(): Promise<VaultStatus>;
  ListHosts(): Promise<Host[]>;
  GetWorkspace(): Promise<WorkspaceView>;
  ListGroups(): Promise<Group[]>;
  ListIdentities(): Promise<Identity[]>;
  GetHostPassword(id: string): Promise<string>;
  GetIdentityPassword(id: string): Promise<string>;
  CreateGroup(name: string): Promise<Group>;
  SaveGroup(group: Group): Promise<Group>;
  SaveIdentity(
    identity: Identity,
    password: string,
    passphrase: string,
  ): Promise<Identity>;
  DeleteIdentity(id: string): Promise<void>;
  ConnectWorkspaceHost(
    workspaceId: string,
    hostId: string,
    password: string,
    passphrase: string,
    fingerprint: string,
  ): Promise<ConnectResult>;
  ReconnectWorkspaceHost(
    sessionId: string,
    workspaceId: string,
    hostId: string,
    password: string,
    passphrase: string,
    fingerprint: string,
  ): Promise<ConnectResult>;
  DeleteGroup(name: string): Promise<void>;
  SaveHost(host: Host, password: string): Promise<Host>;
  DeleteHost(id: string): Promise<void>;
  ChooseKey(): Promise<string>;
  ConnectHost(
    id: string,
    password: string,
    passphrase: string,
    fingerprint: string,
  ): Promise<ConnectResult>;
  ReconnectHost(
    sessionId: string,
    hostId: string,
    password: string,
    passphrase: string,
    fingerprint: string,
  ): Promise<ConnectResult>;
  GetLocalShells(): Promise<LocalShellOption[]>;
  GetServerMetrics(sessionId: string): Promise<ServerMetrics>;
  GetDockerOverview(sessionId: string, includeMetrics: boolean): Promise<DockerOverview>;
  StartDockerExec(sessionId: string, id: string, shell: "sh" | "bash"): Promise<string>;
  GetDockerDetails(sessionId: string, id: string): Promise<DockerDetails>;
  GetDockerLogs(sessionId: string, id: string): Promise<DockerLogs>;
  DockerContainerAction(sessionId: string, id: string, action: DockerAction): Promise<void>;
  StartLocalShell(shell: LocalShell): Promise<string>;
  WriteSession(id: string, data: string): Promise<void>;
  ResizeSession(id: string, rows: number, columns: number): Promise<void>;
  DisconnectSession(id: string): Promise<void>;
};

type NativeWebView = Window & {
  chrome?: { webview?: { postMessage?: (message: string) => void } };
  webkit?: { messageHandlers?: { external?: { postMessage?: (message: string) => void } } };
};

const webview: NativeWebView = window;

// Wails adds its environment metadata after navigation. The native bridge is
// available when the frontend starts and distinguishes the desktop from a preview.
export const isDesktop =
  typeof webview.chrome?.webview?.postMessage === "function" ||
  typeof webview.webkit?.messageHandlers?.external?.postMessage === "function";

function call<Method extends keyof Backend>(
  method: Method,
  ...args: Parameters<Backend[Method]>
): ReturnType<Backend[Method]> {
  if (!isDesktop) throw new Error("Open the desktop app to use SSH connections.");
  return Call.ByName(`main.App.${method}`, ...args) as ReturnType<Backend[Method]>;
}

export const api = {
  getMCPSettings: () => call("GetMCPSettings"),
  saveMCPSettings: (settings: MCPSettings) => call("SaveMCPSettings", settings),
  registerCodexMCP: () => call("RegisterCodexMCP"),
  resolveMCPRequest: (id: string, allow: boolean) => call("ResolveMCPRequest", id, allow),
  getDockerOverview: (sessionId: string, includeMetrics: boolean) => call("GetDockerOverview", sessionId, includeMetrics),
  startDockerExec: (sessionId: string, id: string, shell: "sh" | "bash") => call("StartDockerExec", sessionId, id, shell),
  getDockerDetails: (sessionId: string, id: string) => call("GetDockerDetails", sessionId, id),
  getDockerLogs: (sessionId: string, id: string) => call("GetDockerLogs", sessionId, id),
  dockerContainerAction: (sessionId: string, id: string, action: DockerAction) => call("DockerContainerAction", sessionId, id, action),
  getServerMetrics: (sessionId: string) => call("GetServerMetrics", sessionId),
  getSettings: () => call("GetSettings"),
  saveSettings: (settings: AppSettings) => call("SaveSettings", settings),
  openExternalLink: (url: string) => call("OpenExternalLink", url),
  connectSFTP: (
    workspaceId: string,
    hostId: string,
    password: string,
    passphrase: string,
    fingerprint = "",
  ) =>
    call(
      "ConnectSFTP",
      workspaceId,
      hostId,
      password,
      passphrase,
      fingerprint,
    ),
  reconnectSFTP: (
    sessionId: string,
    workspaceId: string,
    hostId: string,
    password: string,
    passphrase: string,
    fingerprint = "",
  ) =>
    call(
      "ReconnectSFTP",
      sessionId,
      workspaceId,
      hostId,
      password,
      passphrase,
      fingerprint,
    ),
  listLocalFiles: (path: string) => call("ListLocalFiles", path),
  getFileStorage: (sessionId: string, path: string) => call("GetFileStorage", sessionId, path),
  listSFTPFiles: (sessionId: string, path: string) =>
    call("ListSFTPFiles", sessionId, path),
  chooseLocalFolder: async () => (await call("ChooseLocalFolder")) ?? "",
  chooseUploadFiles: async () => (await call("ChooseUploadFiles")) ?? [],
  createFileFolder: (
    sessionId: string,
    side: string,
    parent: string,
    name: string,
  ) => call("CreateFileFolder", sessionId, side, parent, name),
  transferSFTP: (
    sessionId: string,
    id: string,
    direction: string,
    sources: string[],
    target: string,
    overwrite: boolean,
    peerSessionId = "",
  ) =>
    call(
      "TransferSFTP",
      sessionId,
      id,
      direction,
      sources,
      target,
      overwrite,
      peerSessionId,
    ),
  cancelSFTPTransfer: (sessionId: string, id: string) =>
    call("CancelSFTPTransfer", sessionId, id),
  getAppVersion: () => call("GetAppVersion"),
  getUpdateStatus: () => call("GetUpdateStatus"),
  installUpdate: () => call("InstallUpdate"),
  getAccount: () => call("GetAccount"),
  beginLogin: () => call("BeginLogin"),
  cancelLogin: () => call("CancelLogin"),
  logout: () => call("Logout"),
  getVaultStatus: () => call("GetVaultStatus"),
  configureVaultSync: (password: string, direction = "") =>
    call("ConfigureVaultSync", password, direction),
  syncVault: () => call("SyncVault"),
  pauseVaultSync: () => call("PauseVaultSync"),
  listHosts: () => call("ListHosts"),
  getHostPassword: (id: string) => call("GetHostPassword", id),
  getIdentityPassword: (id: string) => call("GetIdentityPassword", id),
  listGroups: () => call("ListGroups"),
  getWorkspace: () => call("GetWorkspace"),
  saveGroup: (group: Group) => call("SaveGroup", group),
  saveIdentity: (identity: Identity, password: string, passphrase: string) =>
    call("SaveIdentity", identity, password, passphrase),
  deleteIdentity: (id: string) => call("DeleteIdentity", id),
  createGroup: (name: string) => call("CreateGroup", name),
  deleteGroup: (name: string) => call("DeleteGroup", name),
  saveHost: (host: Host, password = "") => call("SaveHost", host, password),
  deleteHost: (id: string) => call("DeleteHost", id),
  chooseKey: () => call("ChooseKey"),
  connectHost: (
    id: string,
    password: string,
    passphrase: string,
    fingerprint = "",
    workspaceId = "personal",
  ) =>
    call(
      "ConnectWorkspaceHost",
      workspaceId,
      id,
      password,
      passphrase,
      fingerprint,
    ),
  reconnectHost: (
    sessionId: string,
    hostId: string,
    password: string,
    passphrase: string,
    fingerprint = "",
    workspaceId = "personal",
  ) =>
    call(
      "ReconnectWorkspaceHost",
      sessionId,
      workspaceId,
      hostId,
      password,
      passphrase,
      fingerprint,
    ),
  getLocalShells: async () => call("GetLocalShells"),
  startLocalShell: (shell: LocalShell) => call("StartLocalShell", shell),
  writeSession: (id: string, data: string) => call("WriteSession", id, data),
  resizeSession: (id: string, rows: number, columns: number) =>
    call("ResizeSession", id, rows, columns),
  disconnectSession: (id: string) => call("DisconnectSession", id),
};

export function onEvent(
  name: string,
  callback: (data: unknown) => void,
): () => void {
  return isDesktop ? Events.On(name, (event) => callback(event.data)) : () => {};
}
