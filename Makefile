.PHONY: install uninstall dev test doctor roundtrip format typecheck lint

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
