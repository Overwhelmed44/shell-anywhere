WAILS ?= wails3
NPM ?= npm
WINDOWS_PLATFORM ?= windows/amd64
BUILD_TAGS ?=

export WAILS3 := $(WAILS)
export BUILD_TAGS

.PHONY: help dev build installer frontend

help:
	@echo make dev       - run the desktop app with frontend hot reload
	@echo make build     - create the desktop app for this computer
	@echo make installer - create the Windows setup executable
	@echo make frontend  - run the browser-only frontend preview

dev:
	"$(WAILS)" dev -config build/config.yml -port 5173

build:
	node scripts/build-desktop.mjs build

installer:
	node scripts/build-desktop.mjs installer $(WINDOWS_PLATFORM)

frontend:
	$(NPM) --prefix frontend run dev
