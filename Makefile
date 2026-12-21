# The probe starts swamp, tar, the sandbox and swamp's own Deno: that is its job.
ACCEPTED_WARNINGS = deno-command

include puddle.mk

.PHONY: test
test: ## Run every extension test
	$(DENO) test --allow-read --allow-write --allow-run --allow-env --allow-net extensions/models/
