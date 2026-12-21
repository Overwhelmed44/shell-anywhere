package main

import (
	"embed"
	"log"
	"os"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

//go:embed all:frontend/dist
var assets embed.FS

//go:embed build/appicon.png
var appIcon []byte

func main() {
	if len(os.Args) == 2 && os.Args[1] == "--mcp" {
		if err := bridgeMCP(); err != nil {
			log.Fatal(err)
		}
		return
	}
	app, err := NewApp("")
	if err != nil {
		log.Fatal(err)
	}

	desktop := application.New(application.Options{
		Name:     "Shell Anywhere",
		Icon:     appIcon,
		Assets:   application.AssetOptions{Handler: application.BundledAssetFileServer(assets)},
		Services: []application.Service{application.NewService(app)},
		Linux:    application.LinuxOptions{ProgramName: "shell-anywhere"},
	})

	desktop.Event.OnApplicationEvent(events.Common.ApplicationStarted, func(*application.ApplicationEvent) {
		options := application.WebviewWindowOptions{
			Name:           "main",
			Title:          "Shell Anywhere",
			Width:          1280,
			Height:         720,
			MinWidth:       900,
			MinHeight:      600,
			EnableFileDrop: true,
			Linux:          application.LinuxWindow{WebviewGpuPolicy: application.WebviewGpuPolicyNever},
		}
		if screen := primaryScreenAtStartup(desktop); screen != nil {
			area := screen.WorkArea
			width := min(1800, area.Width*9/10)

			if area.Width > 0 && area.Height > 0 {
				options.Height = width / 2
				options.Width = width
				options.MinWidth = min(options.MinWidth, options.Width)
				options.MinHeight = min(options.MinHeight, options.Height)
				options.Screen = screen
			}
		}

		window := desktop.Window.NewWithOptions(options)
		window.OnWindowEvent(events.Common.WindowFilesDropped, func(event *application.WindowEvent) {
			drop := event.Context().DropTargetDetails()
			if drop != nil {
				app.emit("files:dropped", struct {
					X     int      `json:"x"`
					Y     int      `json:"y"`
					Files []string `json:"files"`
				}{drop.X, drop.Y, event.Context().DroppedFiles()})
			}
		})
	})
	app.startup(desktop.Context())
	desktop.OnShutdown(func() { app.shutdown(desktop.Context()) })
	if err := desktop.Run(); err != nil {
		log.Fatal(err)
	}
}

func primaryScreenAtStartup(desktop *application.App) *application.Screen {
	// On macOS and Linux, Wails refreshes the screen cache in a separate
	// startup listener that can finish after the common startup event.
	deadline := time.Now().Add(time.Second)
	for {
		screen := desktop.Screen.GetPrimary()
		if screen != nil || time.Now().After(deadline) {
			return screen
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func (a *App) OpenExternalLink(url string) {
	_ = application.Get().Browser.OpenURL(url)
}

func openFileDialog(title string) *application.OpenFileDialogStruct {
	desktop := application.Get()
	window, _ := desktop.Window.GetByName("main")
	return desktop.Dialog.OpenFile().SetTitle(title).AttachToWindow(window)
}

func (a *App) ChooseKey() (string, error) {
	return openFileDialog("Choose SSH private key").PromptForSingleSelection()
}

func (a *App) ChooseLocalFolder() (string, error) {
	return openFileDialog("Choose local folder").CanChooseFiles(false).CanChooseDirectories(true).PromptForSingleSelection()
}

func (a *App) ChooseUploadFiles() ([]string, error) {
	files, err := openFileDialog("Upload files").PromptForMultipleSelection()
	if files == nil {
		files = []string{}
	}
	return files, err
}

func (a *App) emit(name string, data any) {
	if a.eventSink != nil {
		a.eventSink(name, data)
		return
	}
	if desktop := application.Get(); desktop != nil {
		desktop.Event.Emit(name, data)
	}
}

func (a *App) quitDesktop() {
	application.Get().Quit()
}
