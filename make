#!/bin/sh
# shortcut: Agent Hub hardcodes `make start` but the Agent Project image has no make binary.
exec node --import tsx src/app.ts
