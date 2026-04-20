.PHONY: install uninstall dev test doctor roundtrip format typecheck lint plugin plugin-link plugin-restart

install:
	./install.sh

install-dev:
	./install.sh --skip-launchctl

uninstall:
	./install.sh --uninstall --skip-launchctl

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

doctor:
	bun run cli/src/claudedeck.ts doctor

roundtrip:
	bun run cli/src/claudedeck.ts test-roundtrip

# Plugin targets (Stream Deck MK.2)
plugin:
	bun build --target=node plugin/src/plugin.ts --outfile plugin/com.nickboy.claudedeck.sdPlugin/bin/plugin.js

plugin-link: plugin
	@test -x "$${HOME}/.bun/bin/streamdeck" || (echo 'streamdeck CLI missing at ~/.bun/bin/streamdeck' && exit 1)
	"$${HOME}/.bun/bin/streamdeck" link "$(PWD)/plugin/com.nickboy.claudedeck.sdPlugin"

plugin-restart: plugin
	"$${HOME}/.bun/bin/streamdeck" restart com.nickboy.claudedeck
