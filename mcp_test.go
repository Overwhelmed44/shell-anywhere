package main

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func testClient(t *testing.T, a *App) *mcp.ClientSession {
	t.Helper()
	var transport mcp.Transport
	if binary := os.Getenv("SHELL_ANYWHERE_TEST_BINARY"); binary != "" {
		cmd := exec.Command(binary, "--mcp")
		cmd.Stderr = os.Stderr
		transport = &mcp.CommandTransport{Command: cmd}
	} else {
		bridge := &mcpBridge{dir: a.configDir}
		serverSide, clientSide := mcp.NewInMemoryTransports()
		server, err := newMCPServer(nil, bridge).Connect(t.Context(), serverSide, nil)
		if err != nil {
			t.Fatal(err)
		}
		go func() {
			server.Wait()
			bridge.close()
		}()
		t.Cleanup(func() { server.Close() })
		transport = clientSide
	}
	client := mcp.NewClient(&mcp.Implementation{Name: "Test client", Version: "1"}, nil)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	session, err := client.Connect(ctx, transport, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { session.Close() })
	return session
}

func callMCP(t *testing.T, client *mcp.ClientSession, name string, in any, wantError bool) string {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	result, err := client.CallTool(ctx, &mcp.CallToolParams{Name: name, Arguments: in})
	if err != nil {
		t.Fatal(err)
	}
	if result.IsError != wantError {
		t.Fatalf("%s: %v", name, result.Content)
	}
	data, err := json.Marshal(result.StructuredContent)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func testMCPApp(t *testing.T) *App {
	t.Helper()
	// macOS user temp directories can exceed the Unix socket path limit.
	if os.PathSeparator == '/' {
		t.Setenv("TMPDIR", "/tmp")
	}
	base := t.TempDir()
	t.Setenv("APPDATA", base)
	t.Setenv("XDG_CONFIG_HOME", base)
	t.Setenv("HOME", base)
	app, err := NewApp("")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { app.shutdown(context.Background()) })
	app.passwords = &memoryPasswordStore{values: make(map[string]string)}
	return app
}

func TestMCPHostVisibility(t *testing.T) {
	app := testMCPApp(t)
	if !app.GetMCPSettings().Settings.AutoApprove {
		t.Fatal("auto-approval should default to on")
	}
	if app.GetMCPSettings().Settings.KeepTabUntilReconnect {
		t.Fatal("disconnected tabs should close by default")
	}
	app.hosts = []Host{{ID: "first"}, {ID: "second"}}
	if err := app.SaveMCPSettings(MCPSettings{Enabled: true}); err != nil {
		t.Fatal(err)
	}
	if len(app.GetMCPSettings().Settings.HiddenHosts) != 0 {
		t.Fatal("new installations must start with an empty exclusion list")
	}
	check := func(want ...string) {
		t.Helper()
		p := &mcpPeer{app: app}
		_, result, err := p.list(t.Context(), nil, struct{}{})
		var got []string
		for _, h := range result.Hosts {
			got = append(got, h.ID)
		}
		if err != nil || !slices.Equal(got, want) {
			t.Fatalf("got %v, want %v, error %v", got, want, err)
		}
	}
	check("first", "second")
	app.stopMCP()
	if err := os.WriteFile(filepath.Join(app.configDir, "mcp.json"), []byte(`{"enabled":true,"hosts":["personal/first"]}`), 0600); err != nil {
		t.Fatal(err)
	}
	app.startMCP()
	if !app.GetMCPSettings().Settings.AutoApprove {
		t.Fatal("missing auto-approval preference should use the default")
	}
	check("first")
	app.stopMCP()
	app.hosts = append(app.hosts, Host{ID: "new"})
	app.startMCP()
	check("first", "new")
	if err := app.SaveMCPSettings(MCPSettings{Enabled: true, HiddenHosts: []string{"other/second"}}); err != nil {
		t.Fatal(err)
	}
	check("first", "second", "new")
}

func TestMCPRegisterCodex(t *testing.T) {
	app := testMCPApp(t)
	if err := app.RegisterCodexMCP(); err == nil {
		t.Fatal("registered while disabled")
	}
	if os.Getenv("SHELL_ANYWHERE_TEST_CODEX") != "1" {
		t.Skip("set SHELL_ANYWHERE_TEST_CODEX=1 to run the installed CLI in a temporary profile")
	}
	home := t.TempDir()
	t.Setenv("CODEX_HOME", home)
	if err := app.SaveMCPSettings(MCPSettings{Enabled: true}); err != nil {
		t.Fatal(err)
	}
	if err := app.RegisterCodexMCP(); err != nil {
		t.Fatal(err)
	}
	config := filepath.Join(home, "config.toml")
	data, err := os.ReadFile(config)
	if err != nil || !bytes.Contains(data, []byte("[mcp_servers.shell-anywhere]")) || !bytes.Contains(data, []byte("--mcp")) {
		t.Fatalf("missing stdio registration: %v", err)
	}
	if err := app.RegisterCodexMCP(); err != nil {
		t.Fatal(err)
	}
	custom := []byte("[mcp_servers.shell-anywhere]\ncommand = 'custom'\n")
	if err := os.WriteFile(config, custom, 0600); err != nil {
		t.Fatal(err)
	}
	if err := app.RegisterCodexMCP(); err == nil {
		t.Fatal("accepted conflicting registration")
	}
	if got, err := os.ReadFile(config); err != nil || !bytes.Equal(got, custom) {
		t.Fatal("custom registration changed")
	}
}

func TestMCPReconnect(t *testing.T) {
	app := testMCPApp(t)
	client := testClient(t, app)
	if tools, err := client.ListTools(t.Context(), nil); err != nil || len(tools.Tools) != 4 {
		t.Fatalf("tools before desktop startup: %v, %v", tools, err)
	}
	callMCP(t, client, "list_hosts", struct{}{}, true)
	app.hosts = []Host{{ID: "first"}}
	if err := app.SaveMCPSettings(MCPSettings{Enabled: true}); err != nil {
		t.Fatal(err)
	}
	if out := callMCP(t, client, "list_hosts", struct{}{}, false); !strings.Contains(out, "first") {
		t.Fatal(out)
	}

	app.stopMCP()
	app.startMCP()
	if out := callMCP(t, client, "list_hosts", struct{}{}, false); !strings.Contains(out, "first") {
		t.Fatal(out)
	}
	if err := app.SaveMCPSettings(MCPSettings{}); err != nil {
		t.Fatal(err)
	}
	callMCP(t, client, "list_hosts", struct{}{}, true)
	if err := app.SaveMCPSettings(MCPSettings{Enabled: true, HiddenHosts: []string{"personal/first"}}); err != nil {
		t.Fatal(err)
	}
	if out := callMCP(t, client, "list_hosts", struct{}{}, false); out != `{"hosts":[]}` {
		t.Fatal(out)
	}
}

func TestMCPInteractive(t *testing.T) {
	app := testMCPApp(t)
	var allow atomic.Bool
	var prompts atomic.Int32
	opened := make(chan mcpSessionInfo, 8)
	closed := make(chan sessionEvent, 8)
	app.eventSink = func(name string, v any) {
		switch name {
		case "mcp:request":
			prompts.Add(1)
			app.ResolveMCPRequest(v.(mcpSessionInfo).ID, allow.Load())
		case "mcp:opened":
			opened <- v.(mcpSessionInfo)
		case "terminal:closed":
			closed <- v.(sessionEvent)
		}
	}
	h, err := app.SaveHost(Host{Name: "Fixture", Address: "127.0.0.1", Port: testInteractiveServer(t), Username: "test", AuthMethod: "password", SavedPassword: true}, "secret")
	if err != nil {
		t.Fatal(err)
	}
	hidden, err := app.SaveHost(Host{Name: "Private", Address: "hidden.test", Port: 22, AuthMethod: "password"}, "secret")
	if err != nil {
		t.Fatal(err)
	}
	if app.GetMCPSettings().Settings.Enabled {
		t.Fatal("MCP enabled by default")
	}
	settings := MCPSettings{
		Enabled: true, AutoApprove: false, KeepTabUntilReconnect: true,
		HiddenHosts: []string{"personal/" + hidden.ID},
	}
	if err := app.SaveMCPSettings(settings); err != nil {
		t.Fatal(err)
	}
	app.stopMCP()
	app.startMCP()
	if status := app.GetMCPSettings(); !status.Settings.Enabled || !status.Settings.KeepTabUntilReconnect ||
		status.Error != "" || !slices.Equal(status.Settings.HiddenHosts, settings.HiddenHosts) {
		t.Fatal(status)
	}
	client := testClient(t, app)
	tools, err := client.ListTools(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, tool := range tools.Tools {
		names = append(names, tool.Name)
	}
	slices.Sort(names)
	if strings.Join(names, ",") != "connect,disconnect,interact,list_hosts" {
		t.Fatal(names)
	}
	hosts := callMCP(t, client, "list_hosts", struct{}{}, false)
	if !strings.Contains(hosts, h.ID) || strings.Contains(hosts, "Private") || strings.Contains(hosts, "secret") || strings.Contains(hosts, "keyPath") {
		t.Fatal(hosts)
	}
	callMCP(t, client, "connect", connectArgs{hidden.ID}, true)
	callMCP(t, client, "connect", connectArgs{h.ID}, true)
	if prompts.Load() != 1 {
		t.Fatal("only the visible host should require approval after restart")
	}
	settings.AutoApprove = true
	if err := app.SaveMCPSettings(settings); err != nil {
		t.Fatal(err)
	}
	callMCP(t, client, "connect", connectArgs{hidden.ID}, true)
	callMCP(t, client, "connect", connectArgs{h.ID}, true) // unknown SSH key
	challenge, err := app.ConnectHost(h.ID, "", "", "")
	if err != nil || challenge.Status != "host_key_unknown" {
		t.Fatal(challenge, err)
	}
	manual, err := app.ConnectHost(h.ID, "", "", challenge.Fingerprint)
	if err != nil || manual.Status != "connected" {
		t.Fatal(manual, err)
	}
	callMCP(t, client, "interact", interactArgs{SessionID: manual.SessionID, Input: "no"}, true)
	callMCP(t, client, "disconnect", sessionArgs{manual.SessionID}, true)

	connect := func() string {
		t.Helper()
		result := callMCP(t, client, "connect", connectArgs{h.ID}, false)
		select {
		case event := <-opened:
			if event.Client != "Test client" || !strings.Contains(result, event.ID) {
				t.Fatal(result, event.Client)
			}
			return event.ID
		case <-time.After(time.Second):
			t.Fatal("missing terminal tab")
		}
		return ""
	}
	expectClosed := func(id string, keepTab bool) {
		t.Helper()
		select {
		case event := <-closed:
			if event.SessionID != id || event.KeepTab != keepTab {
				t.Fatal(event)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("missing close event")
		}
	}
	id := connect()
	if prompts.Load() != 1 {
		t.Fatal("auto-approval displayed a prompt")
	}
	settings.AutoApprove = false
	if err := app.SaveMCPSettings(settings); err != nil {
		t.Fatal(err)
	}
	callMCP(t, client, "connect", connectArgs{h.ID}, true)
	if prompts.Load() != 2 {
		t.Fatal("turning off auto-approval must restore the prompt for new connections")
	}
	allow.Store(true)
	other := testClient(t, app)
	callMCP(t, other, "interact", interactArgs{SessionID: id}, true)
	callMCP(t, other, "disconnect", sessionArgs{id}, true)
	if err := app.WriteSession(id, "no"); err == nil {
		t.Fatal("desktop input accepted")
	}
	if out := callMCP(t, client, "interact", interactArgs{SessionID: id}, false); !strings.Contains(out, "ready") {
		t.Fatal(out)
	}
	if out := callMCP(t, client, "interact", interactArgs{SessionID: id, Input: "ping\n"}, false); !strings.Contains(out, "ping") || strings.Contains(out, "ready") {
		t.Fatal(out)
	}
	zero := 0
	if out := callMCP(t, client, "interact", interactArgs{SessionID: id, WaitMS: &zero}, false); !strings.Contains(out, `"output":""`) {
		t.Fatal(out)
	}
	callMCP(t, client, "disconnect", sessionArgs{id}, false)
	expectClosed(id, true)
	id = connect()
	app.DisconnectSession(id)
	expectClosed(id, true)
	if out := callMCP(t, client, "interact", interactArgs{SessionID: id}, false); !strings.Contains(out, `"connected":false`) {
		t.Fatal(out)
	}
	id = connect()
	if err := app.SaveMCPSettings(MCPSettings{Enabled: true, HiddenHosts: []string{"personal/" + h.ID}}); err != nil {
		t.Fatal(err)
	}
	expectClosed(id, false)
	callMCP(t, client, "interact", interactArgs{SessionID: id}, true)
	if err := app.SaveMCPSettings(settings); err != nil {
		t.Fatal(err)
	}
	id = connect()
	client.Close()
	expectClosed(id, true)
	if err := app.SaveMCPSettings(MCPSettings{}); err != nil {
		t.Fatal(err)
	}
	if err := app.WriteSession(manual.SessionID, "still here"); err != nil {
		t.Fatal(err)
	}
}

func TestMCPOutput(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	term := &mcpTerminal{peer: &mcpPeer{ctx: t.Context()}, changed: make(chan struct{}, 1)}
	term.appendOutput(bytes.Repeat([]byte("X"), mcpBufferLimit+10))
	term.appendOutput([]byte("tail"))
	cancel()
	if _, err := term.read(ctx, time.Second); err == nil {
		t.Fatal("cancel ignored")
	}
	out, err := term.read(t.Context(), 0)
	if err != nil || !out.Truncated || len(out.Output) != mcpBufferLimit || !strings.HasSuffix(out.Output, "tail") {
		t.Fatal("output limit")
	}
	start := time.Now()
	out, err = term.read(t.Context(), 50*time.Millisecond)
	if err != nil || time.Since(start) < 45*time.Millisecond || out.Truncated || out.Output != "" || !out.Connected {
		t.Fatal("empty read")
	}
	term.appendOutput([]byte("end"))
	term.finish()
	out, err = term.read(t.Context(), time.Second)
	if err != nil || out.Output != "end" || out.Connected {
		t.Fatal("final output")
	}
}
