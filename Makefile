test:
	bun test

check:
	bun build --target=bun --outdir=/tmp/ns-check src/cli.ts && rm -rf /tmp/ns-check

clean:
	rm -rf node_modules /tmp/ns-check

.PHONY: test check clean
