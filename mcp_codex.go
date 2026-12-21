package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"time"
)

// The frontend never supplies a shell command, a path or arguments.
func (a *App) RegisterCodexMCP() error {
	a.mu.RLock()
	enabled := a.mcp.settings.Enabled && a.mcp.listener != nil
	a.mu.RUnlock()
	if !enabled {
		return errors.New("Enable MCP before adding it to Codex")
	}
	path, err := os.Executable()
	if err != nil {
		return errors.New("Could not locate Shell Anywhere")
	}
	cli, err := exec.LookPath("codex")
	if err != nil || !filepath.IsAbs(cli) || !nativeCodexCLI(cli) {
		cli = installedCodexCLI()
	}
	if cli == "" {
		return errors.New("Codex CLI not found. Install the CLI or use manual setup")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	run := func(args ...string) ([]byte, error) {
		cmd := exec.CommandContext(ctx, cli, args...)
		configureCodexCommand(cmd)
		return cmd.Output()
	}

	// Avoid replacing a user-managed entry, including custom restrictions.
	data, err := run("mcp", "list", "--json")
	var servers []struct {
		Name      string
		Enabled   bool
		Transport struct {
			Command string
			Args    []string
		}
	}
	if err != nil || json.Unmarshal(data, &servers) != nil {
		return errors.New("Could not read the Codex MCP configuration. Check your Codex CLI installation")
	}
	for _, server := range servers {
		if server.Name != "shell-anywhere" {
			continue
		}
		if server.Transport.Command != path || !slices.Equal(server.Transport.Args, []string{"--mcp"}) {
			return errors.New("Codex already has a different shell-anywhere entry. Review it in Codex settings")
		}
		if !server.Enabled {
			return errors.New("Shell Anywhere is registered but disabled in Codex. Enable it in Codex settings")
		}
		return nil
	}
	if _, err := run("mcp", "add", "shell-anywhere", "--", path, "--mcp"); err != nil {
		return errors.New("Could not add Shell Anywhere to Codex. Check the CLI and your configuration permissions")
	}
	return nil
}
