.PHONY: install uninstall disable enable dev test doctor roundtrip format typecheck lint ci plugin plugin-link plugin-restart

install:
	./install.sh

install-dev:
	./install.sh --skip-launchctl

uninstall:
	./install.sh --uninstall --skip-launchctl

# Pause the launchd agent without uninstalling. Inverse: `make enable`.
# See scripts/disable.sh for what is and isn't touched.
disable:
	./scripts/disable.sh

enable:
	./scripts/enable.sh

dev:
	bun run daemon/src/index.ts

test:
	bun test

typecheck:
	bun run typecheck

lint:
	bun run lint

format:
	bunx @biomejs/biome check --write .

# Runs the same four checks CI does (install / typecheck / lint / test
# — skips build since we cross-compile locally via `make release`).
# Pre-push this before opening a PR so CI is a paranoia check, not a
# discovery mechanism. Each push triggers a full CI run (6 jobs) and
# those minutes are billed, so catching problems locally is cheaper.
ci: typecheck lint test
	@echo "\n✅ local CI gate green — safe to push"

doctor:
	bun run cli/src/claudedeck.ts doctor

roundtrip:
	bun run cli/src/claudedeck.ts test-roundtrip

# Plugin targets (Stream Deck MK.2)
plugin: plugin-profile
	bun build --target=node plugin/src/plugin.ts --outfile plugin/com.nickboy.claudedeck.sdPlugin/bin/plugin.js

# Regenerate ClaudeDeck.streamDeckProfile inside the .sdPlugin bundle
# so a fresh install ships a pre-arranged 15-key MK.2 layout the user
# can pick from the Stream Deck profile dropdown (no drag-and-drop).
plugin-profile:
	bun run plugin/scripts/generateProfile.ts

plugin-link: plugin
	@test -x "$${HOME}/.bun/bin/streamdeck" || (echo 'streamdeck CLI missing at ~/.bun/bin/streamdeck' && exit 1)
	"$${HOME}/.bun/bin/streamdeck" link "$(PWD)/plugin/com.nickboy.claudedeck.sdPlugin"

plugin-restart: plugin
	"$${HOME}/.bun/bin/streamdeck" restart com.nickboy.claudedeck

# Release — produce dist/*.streamDeckPlugin + codesigned daemon/cli binaries.
# Re-reads versions from plugin/package.json so bumping one place is enough.
release: plugin
	mkdir -p dist
	BUN_NO_CODESIGN_MACHO_BINARY=1 bun build --compile --target=bun-darwin-arm64 \
		daemon/src/index.ts --outfile dist/claudedeck-daemon
	codesign --sign - --force dist/claudedeck-daemon
	BUN_NO_CODESIGN_MACHO_BINARY=1 bun build --compile --target=bun-darwin-arm64 \
		cli/src/claudedeck.ts --outfile dist/claudedeck
	codesign --sign - --force dist/claudedeck
	rm -f dist/com.nickboy.claudedeck.streamDeckPlugin
	"$${HOME}/.bun/bin/streamdeck" pack -f -o dist plugin/com.nickboy.claudedeck.sdPlugin
	@echo
	@echo "Release artefacts ready in ./dist/:"
	@ls -la dist/
