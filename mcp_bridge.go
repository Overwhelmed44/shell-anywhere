package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/google/jsonschema-go/jsonschema"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// Keep stdio alive independently of the desktop. Only the desktop handles
// credentials, permissions, approvals and SSH.
type mcpBridge struct {
	dir     string
	mu      sync.Mutex
	session *mcp.ClientSession
}

func bridgeMCP() error {
	base, err := os.UserConfigDir()
	if err != nil {
		return err
	}
	bridge := &mcpBridge{dir: filepath.Join(base, configDirectory)}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	defer bridge.close()
	reader := &mcpReader{os.Stdin, cancel}
	err = newMCPServer(nil, bridge).Run(ctx, &mcp.IOTransport{Reader: reader, Writer: os.Stdout})
	if errors.Is(err, context.Canceled) {
		return nil
	}
	return err
}

// Both endpoints advertise the same input and output schemas. Forward the
// desktop's complete result, including errors, without encoding it twice.
func addMCPTool[In, Out any](server *mcp.Server, bridge *mcpBridge, tool *mcp.Tool, handler mcp.ToolHandlerFor[In, Out]) {
	if bridge == nil {
		mcp.AddTool(server, tool, handler)
		return
	}
	input, err := jsonschema.For[In](nil)
	if err != nil {
		panic(err)
	}
	output, err := jsonschema.For[Out](nil)
	if err != nil {
		panic(err)
	}
	tool.InputSchema = input
	tool.OutputSchema = output
	server.AddTool(tool, bridge.call)
}

func (b *mcpBridge) close() {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.session != nil {
		b.session.Close()
		b.session = nil
	}
}

func (b *mcpBridge) desktop(ctx context.Context, info *mcp.Implementation) (*mcp.ClientSession, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.session != nil {
		pingCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		err := b.session.Ping(pingCtx, nil)
		cancel()
		if err == nil {
			return b.session, nil
		}
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		b.session.Close()
		b.session = nil
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	conn, err := dialMCP(b.dir)
	if err != nil {
		return nil, errors.New("open Shell Anywhere and enable MCP in Settings")
	}
	if info == nil {
		info = &mcp.Implementation{Name: "MCP client", Version: "unknown"}
	}
	client := mcp.NewClient(info, nil)
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	b.session, err = client.Connect(ctx, &mcp.IOTransport{Reader: conn, Writer: conn}, nil)
	if err != nil {
		conn.Close()
		return nil, errors.New("could not initialize MCP in Shell Anywhere")
	}
	return b.session, nil
}

func (b *mcpBridge) call(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
	session, err := b.desktop(ctx, req.Session.InitializeParams().ClientInfo)
	if err == nil {
		// Never replay a command after a lost response. The desktop may have run it.
		result, callErr := session.CallTool(ctx, &mcp.CallToolParams{Name: req.Params.Name, Arguments: req.Params.Arguments})
		if callErr == nil {
			return result, nil
		}
		err = errors.New("Shell Anywhere disconnected during the call. Check the result before retrying")
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	result := &mcp.CallToolResult{}
	result.SetError(err)
	return result, nil
}
