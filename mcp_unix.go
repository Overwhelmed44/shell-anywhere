//go:build !windows

package main

import (
	"errors"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"time"
)

func nativeCodexCLI(string) bool      { return true }
func configureCodexCommand(*exec.Cmd) {}

func installedCodexCLI() string {
	for _, path := range []string{"/opt/homebrew/bin/codex", "/usr/local/bin/codex", "/Applications/Codex.app/Contents/Resources/codex"} {
		if _, err := exec.LookPath(path); err == nil {
			return path
		}
	}
	return ""
}

func listenMCP(dir string) (net.Listener, error) {
	private := filepath.Join(dir, "mcp")
	if err := os.MkdirAll(private, 0700); err != nil {
		return nil, err
	}
	if err := os.Chmod(private, 0700); err != nil {
		return nil, err
	}
	path := filepath.Join(private, "server.sock")
	// Only clear a stale socket after an unclean exit.
	if info, err := os.Lstat(path); err == nil && info.Mode()&os.ModeSocket != 0 {
		c, err := dialMCP(dir)
		if err == nil {
			c.Close()
		} else if errors.Is(err, syscall.ECONNREFUSED) {
			_ = os.Remove(path)
		}
	}
	return net.Listen("unix", path)
}

func dialMCP(dir string) (net.Conn, error) {
	return net.DialTimeout("unix", filepath.Join(dir, "mcp", "server.sock"), 3*time.Second)
}
