#!/usr/bin/env node
import { runCli } from "./run";

process.exitCode = await runCli(process.argv.slice(2), {
  log: (message) => console.log(message),
  error: (message) => console.error(message),
});
