#!/usr/bin/env node
import { VERSION, bridge, configuration } from "./bridge.js";

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === "--help") {
  console.log("Usage: proofline-mcp [--check | --help | --version]\n\nSet PROOFLINE_TOKEN to a scoped Proofline token.\nOptional: PROOFLINE_BASE_URL (default https://proofline.sh).\nReads MCP JSON-RPC from stdin and writes responses to stdout.\nRequires Node.js 22 or later.");
} else if (args.length === 1 && args[0] === "--version") {
  console.log(VERSION);
} else if (args.length === 1 && args[0] === "--check") {
  try {
    const config = configuration(process.env);
    console.log(`Proofline MCP configuration valid (${config.origin}).`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Invalid configuration.");
    process.exitCode = 1;
  }
} else if (args.length) {
  console.error("Unknown arguments. Run proofline-mcp --help.");
  process.exitCode = 1;
} else {
  try {
    const config = configuration(process.env);
    process.exitCode = await bridge(process.stdin, process.stdout, process.stderr, config);
    process.stdin.destroy();
  } catch (error) {
    console.error(
      error instanceof Error
        ? error.message
        : "Proofline MCP configuration invalid. Set PROOFLINE_TOKEN and use an HTTPS origin for PROOFLINE_BASE_URL.",
    );
    process.exitCode = 1;
  }
}
