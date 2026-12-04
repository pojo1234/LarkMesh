.PHONY: start

# shortcut: Agent Hub currently overrides the image CMD with make start; remove when it honors agent-project.json.
start:
	exec node --import tsx src/app.ts
