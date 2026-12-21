package main

import (
	"crypto/sha256"
	"fmt"
	"net"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

func nativeCodexCLI(path string) bool { return strings.EqualFold(filepath.Ext(path), ".exe") }

func configureCodexCommand(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
}

// Desktop launches may lack the PATH supplied inside Codex itself.
func installedCodexCLI() string {
	packages, err := registry.OpenKey(registry.CURRENT_USER,
		`Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages`,
		registry.ENUMERATE_SUB_KEYS|registry.QUERY_VALUE)
	if err != nil {
		return ""
	}
	defer packages.Close()
	names, _ := packages.ReadSubKeyNames(-1)
	for _, name := range names {
		if !strings.HasPrefix(name, "OpenAI.Codex_") || !strings.HasSuffix(name, "__2p2nqsd0c76g0") {
			continue
		}
		key, err := registry.OpenKey(packages, name, registry.QUERY_VALUE)
		if err != nil {
			continue
		}
		root, _, err := key.GetStringValue("PackageRootFolder")
		key.Close()
		if err == nil && filepath.IsAbs(root) {
			if path, err := exec.LookPath(filepath.Join(root, "app", "resources", "codex.exe")); err == nil {
				return path
			}
		}
	}
	return ""
}

func mcpPipe(dir string) string {
	return fmt.Sprintf(`\\.\pipe\ShellAnywhere-MCP-%x`, sha256.Sum256([]byte(dir)))
}

func listenMCP(dir string) (net.Listener, error) {
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return nil, err
	}
	return winio.ListenPipe(mcpPipe(dir), &winio.PipeConfig{
		SecurityDescriptor: "D:P(A;;GA;;;" + user.User.Sid.String() + ")",
	})
}

func dialMCP(dir string) (net.Conn, error) {
	timeout := 3 * time.Second
	return winio.DialPipe(mcpPipe(dir), &timeout)
}
