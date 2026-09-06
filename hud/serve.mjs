#!/usr/bin/env node
// The v0.1 HUD depended on shell interpolation and the removed render command.
console.error("The v0.1 HUD is retired. Use entity-learn query/get; see README.md for the v0.2 API.");
process.exitCode = 1;
