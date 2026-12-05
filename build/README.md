# Build directory

- bin/ contains build outputs
- config.yml configures the Wails v3 development watcher
- darwin/Info.plist provides the macOS bundle metadata
- linux/ contains the Linux packaging metadata
- windows/ contains the Windows icon, manifest and NSIS installer scripts

The scripts/build-desktop.mjs script builds the frontend and desktop binary and creates the macOS bundle or Windows installer as needed. Release versions are read from the root wails.json metadata file.
