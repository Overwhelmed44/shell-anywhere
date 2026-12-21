package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"slices"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// --mcp is a byte relay. Only the running desktop process handles credentials,
// policy, approval and SSH. No TCP listener or second copy of the vault.
func bridgeMCP() error {
	base, err := os.UserConfigDir()
	if err != nil {
		return err
	}
	conn, err := dialMCP(filepath.Join(base, configDirectory))
	if err != nil {
		return errors.New("open Shell Anywhere and enable MCP in Settings")
	}
	defer conn.Close()
	done := make(chan error, 2)
	go func() { _, err := io.Copy(conn, os.Stdin); done <- err }()
	go func() { _, err := io.Copy(os.Stdout, conn); done <- err }()
	return <-done
}

// Separate from AppSettings: access grants must never be synced.
type MCPSettings struct {
	Enabled     bool     `json:"enabled"`
	AutoApprove bool     `json:"autoApprove"`
	HiddenHosts []string `json:"hiddenHosts"` // workspace/host
}

func defaultMCPSettings() MCPSettings {
	return MCPSettings{AutoApprove: true}
}

type MCPStatus struct {
	Settings   MCPSettings `json:"settings"`
	Executable string      `json:"executable"`
	Error      string      `json:"error"`
}

// Protected by App.mu, like the SSH session registry.
type mcpState struct {
	settings MCPSettings
	listener net.Listener
	cancel   context.CancelFunc
	problem  string
	pending  map[string]chan bool
}

func (a *App) startMCP() {
	a.mu.Lock()
	defer a.mu.Unlock()
	data, err := os.ReadFile(filepath.Join(a.configDir, "mcp.json"))
	if errors.Is(err, os.ErrNotExist) {
		return
	}
	var stored struct {
		MCPSettings
		LegacyHosts json.RawMessage `json:"hosts"`
	}
	// Older files omit autoApprove. An explicit false must survive a restart.
	stored.MCPSettings = defaultMCPSettings()
	if err != nil || json.Unmarshal(data, &stored) != nil {
		a.mcp.problem = "Cannot read MCP permissions. Save new settings to reset them"
		return
	}
	settings := stored.MCPSettings
	if stored.LegacyHosts != nil {
		if err := a.migrateMCPHostsLocked(&settings, stored.LegacyHosts); err != nil {
			a.mcp.problem = "Could not migrate MCP permissions. Review hidden hosts before enabling MCP"
			return
		}
	}
	if settings.Enabled {
		listener, err := listenMCP(a.configDir)
		if err != nil {
			a.mcp.problem = err.Error()
			settings.Enabled = false
		} else {
			a.serveMCPLocked(listener)
		}
	}
	a.mcp.settings = settings
}

// Preserve existing visibility once. Hosts added after migration are visible
// by default, just as on a new installation.
func (a *App) migrateMCPHostsLocked(settings *MCPSettings, data []byte) error {
	var shared []string
	if err := json.Unmarshal(data, &shared); err != nil {
		return err
	}
	if settings.Enabled || len(shared) > 0 {
		workspaces := []string{"personal"}
		for id := range a.workspaces {
			if id != "personal" {
				workspaces = append(workspaces, id)
			}
		}
		for _, id := range workspaces {
			workspace, err := a.workspaceLocked(id)
			if err != nil {
				return err
			}
			for _, host := range workspace.Hosts {
				key := id + "/" + host.ID
				if !slices.Contains(shared, key) {
					settings.HiddenHosts = append(settings.HiddenHosts, key)
				}
			}
		}
	}
	return a.writeMCPSettings(*settings)
}

func (a *App) serveMCPLocked(l net.Listener) {
	ctx, cancel := context.WithCancel(context.Background())
	a.mcp.listener = l
	a.mcp.cancel = cancel
	go func() {
		for {
			conn, err := l.Accept()
			if err != nil {
				return
			}
			go a.serveMCPClient(ctx, conn)
		}
	}()
}

func (a *App) serveMCPClient(parent context.Context, conn net.Conn) {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	defer conn.Close()
	peer := &mcpPeer{app: a, ctx: ctx, sessions: make(map[string]*mcpTerminal)}
	// Close SSH immediately on transport loss, including a blocked PTY write.
	stop := context.AfterFunc(ctx, peer.close)
	defer func() {
		if stop() {
			peer.close()
		}
	}()
	// Cancel outstanding approval and read waits as soon as the client exits.
	reader := &mcpReader{conn, cancel}
	_ = peer.server().Run(ctx, &mcp.IOTransport{Reader: reader, Writer: conn})
}

type mcpReader struct {
	net.Conn
	cancel context.CancelFunc
}

func (r *mcpReader) Read(p []byte) (int, error) {
	n, err := r.Conn.Read(p)
	if err != nil {
		r.cancel()
	}
	return n, err
}

func (a *App) stopMCP() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.mcp.settings.Enabled = false
	a.stopMCPLocked()
}

func (a *App) stopMCPLocked() {
	if a.mcp.listener != nil {
		a.mcp.cancel()
		a.mcp.listener.Close()
		a.mcp.listener = nil
	}
}

func (a *App) GetMCPSettings() MCPStatus {
	a.mu.RLock()
	defer a.mu.RUnlock()
	path, _ := os.Executable()
	settings := a.mcp.settings
	settings.HiddenHosts = append([]string{}, settings.HiddenHosts...)
	return MCPStatus{Settings: settings, Executable: path, Error: a.mcp.problem}
}

func (a *App) writeMCPSettings(settings MCPSettings) error {
	data, err := json.MarshalIndent(settings, "", "  ")
	if err != nil {
		return err
	}
	return a.writePreferences("mcp.json", data)
}

func (a *App) SaveMCPSettings(settings MCPSettings) error {
	a.mu.Lock()
	var listener net.Listener
	if settings.Enabled && a.mcp.listener == nil {
		var err error
		listener, err = listenMCP(a.configDir)
		if err != nil {
			a.mu.Unlock()
			return err
		}
	}
	if err := a.writeMCPSettings(settings); err != nil {
		a.mu.Unlock()
		if listener != nil {
			listener.Close()
		}
		return err
	}
	a.mcp.settings = settings
	a.mcp.problem = ""
	if listener != nil {
		a.serveMCPLocked(listener)
	}
	if !settings.Enabled {
		a.stopMCPLocked()
	}
	var revoke []string
	for id, s := range a.sessions {
		if s.mcp != nil && !s.mcp.allowedLocked() {
			revoke = append(revoke, id)
		}
	}
	a.mu.Unlock()
	for _, id := range revoke {
		a.DisconnectSession(id)
	}
	return nil
}

func (a *App) permitsMCPLocked(h Host) bool {
	return a.mcp.settings.Enabled && !slices.Contains(a.mcp.settings.HiddenHosts, h.WorkspaceID+"/"+h.ID)
}

type mcpSessionInfo struct {
	ID     string `json:"id"`
	Client string `json:"client"`
	Host   Host   `json:"host"`
}

func (a *App) approveMCP(ctx context.Context, t *mcpTerminal) error {
	id := t.session.ID
	a.mu.Lock()
	if a.mcp.settings.AutoApprove {
		a.mu.Unlock()
		return nil
	}
	answer := make(chan bool, 1)
	if a.mcp.pending == nil {
		a.mcp.pending = make(map[string]chan bool)
	}
	a.mcp.pending[id] = answer
	a.mu.Unlock()
	defer func() {
		a.mu.Lock()
		delete(a.mcp.pending, id)
		a.mu.Unlock()
		a.emit("mcp:resolved", id)
	}()
	a.emit("mcp:request", t.session)
	select {
	case approved := <-answer:
		if approved {
			return nil
		}
		return errors.New("SSH access denied")
	case <-time.After(45 * time.Second):
		return errors.New("approval timed out in Shell Anywhere")
	case <-ctx.Done():
		return ctx.Err()
	case <-t.peer.ctx.Done():
		return errors.New("MCP client disconnected")
	}
}

func (a *App) ResolveMCPRequest(id string, allow bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if answer := a.mcp.pending[id]; answer != nil {
		delete(a.mcp.pending, id)
		answer <- allow
	}
}
