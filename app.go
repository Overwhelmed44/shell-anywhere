package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/zalando/go-keyring"
	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/knownhosts"
)

type Host struct {
	ID               string `json:"id"`
	Name             string `json:"name"`
	Address          string `json:"address"`
	Port             int    `json:"port"`
	Username         string `json:"username"`
	AuthMethod       string `json:"authMethod"`
	KeyPath          string `json:"keyPath"`
	Group            string `json:"groupId"`
	IdentityID       string `json:"identityId"`
	UseGroupIdentity bool   `json:"useGroupIdentity"`
	WorkspaceID      string `json:"workspaceId,omitempty"`
	credentialID     string
	Favorite         bool `json:"favorite"`
	SavedPassword    bool `json:"savedPassword"`
}

const passwordService = "shell-anywhere-ssh"

type passwordStore interface {
	Set(string, string) error
	Get(string) (string, error)
	Delete(string) error
}

type systemPasswordStore struct{}

func (systemPasswordStore) Set(id, password string) error {
	return setCredential(passwordService, legacyPasswordService, id, password)
}
func (systemPasswordStore) Get(id string) (string, error) {
	return getCredential(passwordService, legacyPasswordService, id)
}
func (systemPasswordStore) Delete(id string) error {
	return deleteCredential(passwordService, legacyPasswordService, id)
}

type ConnectResult struct {
	Status               string   `json:"status"`
	SessionID            string   `json:"sessionId,omitempty"`
	Fingerprint          string   `json:"fingerprint,omitempty"`
	KeyType              string   `json:"keyType,omitempty"`
	Confirmation         string   `json:"confirmation,omitempty"`
	PreviousFingerprints []string `json:"previousFingerprints,omitempty"`
}

type terminalEvent struct {
	SessionID string `json:"sessionId"`
	Data      string `json:"data"`
}

type sessionEvent struct {
	SessionID string `json:"sessionId"`
	Reason    string `json:"reason"`
	KeepTab   bool   `json:"keepTab,omitempty"`
}

type activeSession struct {
	client    *ssh.Client
	ssh       *ssh.Session
	stdin     io.WriteCloser
	hostID    string
	writeMu   sync.Mutex
	metricsMu sync.Mutex
	dockerMu  sync.Mutex
	execMu    sync.Mutex
	parentID  string
	mcp       *mcpTerminal
}

type localTerminal interface {
	io.ReadWriteCloser
	Resize(columns, rows int) error
	Wait(context.Context) (uint32, error)
}

type localSession struct {
	terminal  localTerminal
	writeMu   sync.Mutex
	closeOnce sync.Once
}

func (s *localSession) close() { s.closeOnce.Do(func() { _ = s.terminal.Close() }) }

type App struct {
	ctx            context.Context
	configDir      string
	mu             sync.RWMutex
	hosts          []Host
	groups         []Group
	identities     []Identity
	workspaceID    string
	workspaces     map[string]string
	sessions       map[string]*activeSession
	locals         map[string]*localSession
	files          map[string]*fileSession
	eventSink      func(string, any)
	passwords      passwordStore
	accountMu      sync.Mutex
	accountLoaded  bool
	account        savedAccount
	accountLogin   *accountLogin
	accounts       passwordStore
	accountHTTP    *http.Client
	accountURL     string
	openAccountURL func(string)
	vault          vaultSync
	updates        updateCheck
	settings       AppSettings
	mcp            mcpState
}

func NewApp(configDir string) (*App, error) {
	if configDir == "" {
		base, err := os.UserConfigDir()
		if err != nil {
			return nil, err
		}
		configDir, err = defaultConfigDir(base)
		if err != nil {
			return nil, err
		}
	}
	if err := os.MkdirAll(configDir, 0700); err != nil {
		return nil, err
	}
	a := &App{
		configDir: configDir,
		sessions:  make(map[string]*activeSession),
		locals:    make(map[string]*localSession),
		files:     make(map[string]*fileSession),
		passwords: systemPasswordStore{},
		accounts:  systemAccountStore{},
		mcp:       mcpState{settings: defaultMCPSettings()},
		vault: vaultSync{
			keys: systemVaultStore{}, requests: make(chan struct{}, 1), stop: make(chan struct{}),
		},
	}

	a.workspaceID = "personal"
	if err := a.loadSettings(); err != nil {
		return nil, err
	}
	a.workspaces = make(map[string]string)
	data, err := os.ReadFile(filepath.Join(configDir, "workspaces.json"))
	if err == nil {
		if err := json.Unmarshal(data, &a.workspaces); err != nil {
			return nil, err
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	for id, name := range a.workspaces {
		if !validRecordID(id) || strings.TrimSpace(name) == "" {
			return nil, errors.New("invalid workspace data")
		}
	}
	workspace, err := a.readWorkspace("personal")
	if err != nil {
		return nil, err
	}
	a.hosts, a.groups, a.identities = workspace.Hosts, workspace.Groups, workspace.Identities

	return a, nil
}

func (a *App) startup(ctx context.Context) {
	a.ctx = ctx
	a.startMCP()
	go a.runVaultSync(ctx)
}

func (a *App) shutdown(ctx context.Context) {
	a.stopMCP()
	if a.vault.stop != nil {
		a.vault.once.Do(func() { close(a.vault.stop) })
	}
	a.closeAccountLogin()
	a.mu.Lock()
	sessions := a.sessions
	a.sessions = make(map[string]*activeSession)
	files := a.files
	a.files = make(map[string]*fileSession)
	locals := a.locals
	a.locals = make(map[string]*localSession)
	a.mu.Unlock()
	for _, session := range sessions {
		_ = session.ssh.Close()
		_ = session.client.Close()
	}
	for _, session := range files {
		session.close()
	}
	for _, session := range locals {
		session.close()
	}
}

type unknownHostKey struct {
	fingerprint          string
	keyType              string
	changed              bool
	previousFingerprints []string
}

func (e *unknownHostKey) Error() string { return "host key has not been trusted" }

func (a *App) ConnectHost(hostID, password, passphrase, trustedFingerprint string) (ConnectResult, error) {
	return a.connectHost("", "", hostID, password, passphrase, trustedFingerprint, "ssh")
}

func (a *App) ReconnectHost(sessionID, hostID, password, passphrase, trustedFingerprint string) (ConnectResult, error) {
	if sessionID == "" {
		return ConnectResult{}, errors.New("session ID is required")
	}
	return a.connectHost(sessionID, "", hostID, password, passphrase, trustedFingerprint, "ssh")
}

func (a *App) connectHost(sessionID, workspaceID, hostID, password, passphrase, trustedFingerprint, protocol string) (ConnectResult, error) {
	a.mu.RLock()
	if sessionID != "" && (a.sessions[sessionID] != nil || a.locals[sessionID] != nil || a.files[sessionID] != nil) {
		a.mu.RUnlock()
		return ConnectResult{}, errors.New("session is already active")
	}
	if workspaceID == "" {
		workspaceID = a.workspaceID
	}
	workspace, workspaceErr := a.workspaceLocked(workspaceID)
	if workspaceErr != nil {
		a.mu.RUnlock()
		return ConnectResult{}, workspaceErr
	}
	var host Host
	for _, candidate := range workspace.Hosts {
		if candidate.ID == hostID {
			host = resolvedHost(candidate, workspaceID, workspace)
			break
		}
	}
	a.mu.RUnlock()
	if host.ID == "" {
		return ConnectResult{}, errors.New("host not found")
	}
	return a.connectResolved(sessionID, host, password, passphrase, trustedFingerprint, protocol, nil)
}

// Use the exact host and identity shown to the user at approval time.
func (a *App) connectResolved(sessionID string, host Host, password, passphrase, trustedFingerprint, protocol string, mcp *mcpTerminal) (ConnectResult, error) {
	workspaceID := host.WorkspaceID
	address := net.JoinHostPort(host.Address, fmt.Sprint(host.Port))
	knownHostsPath := filepath.Join(a.workspaceDir(workspaceID), "known_hosts")
	if _, err := os.Stat(knownHostsPath); errors.Is(err, os.ErrNotExist) {
		if err := os.WriteFile(knownHostsPath, nil, 0600); err != nil {
			return ConnectResult{}, err
		}
	}
	verifyKnown, err := knownhosts.New(knownHostsPath)
	if err != nil {
		return ConnectResult{}, fmt.Errorf("read known hosts: %w", err)
	}
	var acceptedKey ssh.PublicKey
	var replaceKey bool
	config := &ssh.ClientConfig{
		User:    host.Username,
		Timeout: time.Duration(a.GetSettings().ConnectionTimeoutSeconds) * time.Second,
		HostKeyCallback: func(hostname string, remote net.Addr, key ssh.PublicKey) error {
			err := verifyKnown(hostname, remote, key)
			if err == nil {
				return nil
			}
			var keyError *knownhosts.KeyError
			if !errors.As(err, &keyError) {
				return fmt.Errorf("host key verification failed; the saved key may have changed: %w", err)
			}
			fingerprint := ssh.FingerprintSHA256(key)
			changed := len(keyError.Want) != 0
			replaceKey = trustedFingerprint == "replace:"+fingerprint
			if (changed && !replaceKey) || (!changed && trustedFingerprint != fingerprint && !replaceKey) {
				previous := []string{}
				for _, known := range keyError.Want {
					previous = append(previous, ssh.FingerprintSHA256(known.Key))
				}
				return &unknownHostKey{fingerprint: fingerprint, keyType: key.Type(), changed: changed, previousFingerprints: previous}
			}
			acceptedKey = key
			return nil
		},
	}
	if host.AuthMethod == "password" {
		if password == "" && host.SavedPassword {
			password, err = a.passwords.Get(host.credentialID)
			if err != nil {
				return ConnectResult{}, fmt.Errorf("read saved password: %w", err)
			}
		}
		if password == "" {
			return ConnectResult{}, errors.New("set an SSH password in host settings or its identity settings")
		}
		config.Auth = []ssh.AuthMethod{ssh.Password(password)}
	} else {
		keyPath, err := privateKeyPath(host.KeyPath)
		if err != nil {
			return ConnectResult{}, err
		}
		keyData, err := os.ReadFile(keyPath)
		if err != nil {
			return ConnectResult{}, fmt.Errorf("read private key: %w", err)
		}
		var signer ssh.Signer
		if passphrase == "" {
			passphrase, err = a.passwords.Get(passphraseID(host.credentialID))
			if err != nil && !errors.Is(err, keyring.ErrNotFound) {
				return ConnectResult{}, fmt.Errorf("read saved key passphrase: %w", err)
			}
		}
		if passphrase != "" {
			signer, err = ssh.ParsePrivateKeyWithPassphrase(keyData, []byte(passphrase))
		} else {
			signer, err = ssh.ParsePrivateKey(keyData)
		}
		if err != nil {
			var missing *ssh.PassphraseMissingError
			if errors.As(err, &missing) {
				return ConnectResult{Status: "passphrase_required"}, nil
			}
			return ConnectResult{}, fmt.Errorf("parse private key: %w", err)
		}
		config.Auth = []ssh.AuthMethod{ssh.PublicKeys(signer)}
	}
	client, err := dialSSH(address, config)
	if err != nil {
		var challenge *unknownHostKey
		if errors.As(err, &challenge) {
			status, confirmation := "host_key_unknown", challenge.fingerprint
			if challenge.changed {
				status, confirmation = "host_key_mismatch", "replace:"+challenge.fingerprint
			}
			return ConnectResult{Status: status, Fingerprint: challenge.fingerprint, KeyType: challenge.keyType, Confirmation: confirmation, PreviousFingerprints: challenge.previousFingerprints}, nil
		}
		return ConnectResult{}, fmt.Errorf("connect to %s: %w", address, err)
	}
	if acceptedKey != nil {
		a.mu.Lock()
		err = persistTrustedHostKey(knownHostsPath, address, client.RemoteAddr(), acceptedKey, replaceKey)
		a.mu.Unlock()
		if err != nil {
			_ = client.Close()
			return ConnectResult{}, err
		}
		a.signalVaultSync()
	}
	if host.AuthMethod == "password" && password != "" && host.credentialID != host.ID {
		if err := a.rememberIdentityPassword(workspaceID, host, password); err != nil {
			_ = client.Close()
			return ConnectResult{}, fmt.Errorf("save identity password: %w", err)
		}
	}
	if host.AuthMethod == "key" && passphrase != "" {
		a.mu.Lock()
		currentWorkspace, readErr := a.workspaceLocked(workspaceID)
		if readErr != nil {
			err = readErr
		}
		for _, current := range currentWorkspace.Hosts {
			current = resolvedHost(current, workspaceID, currentWorkspace)
			if current.ID == host.ID && current.AuthMethod == "key" && current.KeyPath == host.KeyPath && current.credentialID == host.credentialID {
				err = a.passwords.Set(passphraseID(host.credentialID), passphrase)
				break
			}
		}
		a.mu.Unlock()
		if err != nil {
			_ = client.Close()
			return ConnectResult{}, fmt.Errorf("save key passphrase: %w", err)
		}
		a.signalVaultSync()
	}
	if protocol == "sftp" {
		return a.startSFTP(client, sessionID)
	}
	remoteSession, err := client.NewSession()
	if err != nil {
		_ = client.Close()
		return ConnectResult{}, err
	}
	stdin, err := remoteSession.StdinPipe()
	if err != nil {
		_ = remoteSession.Close()
		_ = client.Close()
		return ConnectResult{}, err
	}
	id := sessionID
	if id == "" {
		id = newID()
	}
	w := &terminalWriter{app: a, sessionID: id, mcp: mcp}
	remoteSession.Stdout = w
	remoteSession.Stderr = w
	if err := remoteSession.RequestPty("xterm-256color", 32, 110, ssh.TerminalModes{}); err != nil {
		_ = remoteSession.Close()
		_ = client.Close()
		return ConnectResult{}, fmt.Errorf("request terminal: %w", err)
	}
	s := &activeSession{client: client, ssh: remoteSession, stdin: stdin, hostID: host.ID, mcp: mcp}
	a.mu.Lock()
	if mcp != nil && !mcp.allowedLocked() {
		a.mu.Unlock()
		_ = client.Close()
		return ConnectResult{}, errors.New("MCP access expired")
	}
	if a.sessions[id] != nil || a.locals[id] != nil || a.files[id] != nil {
		a.mu.Unlock()
		_ = remoteSession.Close()
		_ = client.Close()
		return ConnectResult{}, errors.New("session is already active")
	}
	a.sessions[id] = s
	a.mu.Unlock()
	if err := remoteSession.Shell(); err != nil {
		a.DisconnectSession(id)
		return ConnectResult{}, fmt.Errorf("start shell: %w", err)
	}
	if mcp != nil {
		a.emit("mcp:opened", mcp.session)
	}
	go func() {
		err := remoteSession.Wait()
		a.mu.Lock()
		emitClosed := a.sessions[id] == s
		if a.sessions[id] == s {
			delete(a.sessions, id)
		}
		a.mu.Unlock()
		_ = client.Close()
		if mcp != nil {
			mcp.finish()
		}
		if !emitClosed {
			return
		}
		reason := "Connection closed"
		if err != nil {
			reason = err.Error()
		}
		a.emitTerminalClosed(id, reason, mcp)
	}()
	return ConnectResult{Status: "connected", SessionID: id}, nil
}

func (a *App) emitTerminalClosed(id, reason string, mcp *mcpTerminal) {
	event := sessionEvent{SessionID: id, Reason: reason}
	if mcp != nil {
		// The MCP client can be gone by now. Only the host's current visibility matters.
		a.mu.RLock()
		event.KeepTab = a.mcp.settings.KeepTabUntilReconnect && a.permitsMCPLocked(mcp.session.Host)
		a.mu.RUnlock()
	}
	a.emit("terminal:closed", event)
}

type terminalWriter struct {
	app       *App
	sessionID string
	mcp       *mcpTerminal
}

func (w *terminalWriter) Write(p []byte) (int, error) {
	if w.mcp != nil {
		w.mcp.appendOutput(p)
	}
	w.app.emit("terminal:output", terminalEvent{SessionID: w.sessionID, Data: base64.StdEncoding.EncodeToString(p)})
	return len(p), nil
}

func (a *App) StartLocalShell(shell string) (string, error) {
	available := false
	for _, option := range localShells() {
		if option.ID == shell {
			available = true
			break
		}
	}
	if !available {
		return "", errors.New("choose a local shell available on this computer")
	}
	terminal, err := startLocalPTY(shell)
	if err != nil {
		return "", fmt.Errorf("start local %s: %w", shell, err)
	}
	id := newID()
	session := &localSession{terminal: terminal}
	a.mu.Lock()
	a.locals[id] = session
	a.mu.Unlock()
	outputDone := make(chan struct{})
	go func() {
		defer close(outputDone)
		_, _ = io.Copy(&terminalWriter{app: a, sessionID: id}, terminal)
	}()
	go func() {
		code, err := terminal.Wait(context.Background())
		session.close()
		<-outputDone
		a.mu.Lock()
		delete(a.locals, id)
		a.mu.Unlock()
		reason := fmt.Sprintf("Local shell exited (%d)", code)
		if err != nil {
			reason = "Local shell closed"
		}
		a.emit("terminal:closed", sessionEvent{SessionID: id, Reason: reason})
	}()
	return id, nil
}

type LocalShellOption struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

func (a *App) GetLocalShells() []LocalShellOption {
	return localShells()
}

func (a *App) WriteSession(id, data string) error {
	a.mu.RLock()
	s := a.sessions[id]
	local := a.locals[id]
	a.mu.RUnlock()
	if local != nil {
		local.writeMu.Lock()
		defer local.writeMu.Unlock()
		_, err := io.WriteString(local.terminal, data)
		return err
	}
	if s == nil {
		return errors.New("session is closed")
	}
	if s.mcp != nil {
		return errors.New("MCP terminals are view only")
	}
	return s.writeInput(data)
}

func (s *activeSession) writeInput(data string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := io.WriteString(s.stdin, data)
	return err
}

func (a *App) ResizeSession(id string, rows, columns int) error {
	if rows < 1 || columns < 1 {
		return errors.New("invalid terminal size")
	}
	a.mu.RLock()
	s := a.sessions[id]
	local := a.locals[id]
	a.mu.RUnlock()
	if local != nil {
		return local.terminal.Resize(columns, rows)
	}
	if s == nil {
		return errors.New("session is closed")
	}
	return s.ssh.WindowChange(rows, columns)
}

func (a *App) DisconnectSession(id string) {
	a.mu.Lock()
	s := a.sessions[id]
	local := a.locals[id]
	files := a.files[id]
	delete(a.sessions, id)
	delete(a.locals, id)
	delete(a.files, id)
	a.mu.Unlock()
	if files != nil {
		files.close()
	}
	if local != nil {
		local.close()
	}
	if s != nil {
		if s.mcp != nil {
			s.mcp.finish()
			a.emitTerminalClosed(id, "MCP session ended", s.mcp)
			_ = s.client.Close()
			return
		}
		_ = s.ssh.Close()
		if s.parentID == "" {
			_ = s.client.Close()
		}
	}
}

func newID() string {
	var bytes [12]byte
	if _, err := rand.Read(bytes[:]); err != nil {
		panic(err)
	}
	return hex.EncodeToString(bytes[:])
}
