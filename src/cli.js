#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { BridgeError, bridge, configuration, listTools } from "./bridge.js";

const toolLine = (tool) => {
  const description = tool.description.replace(/\s+/g, " ").trim();
  if (!description) return tool.name;
  return `${tool.name}: ${description.length > 100 ? `${description.slice(0, 99)}…` : description}`;
};

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === "--help") {
  console.log("Usage: proofline-mcp\n\nSet PROOFLINE_TOKEN to a scoped Proofline token.\nOptional: PROOFLINE_BASE_URL (default https://proofline.sh).\nReads MCP JSON-RPC from stdin and writes responses to stdout.\nRun proofline-mcp --list-tools to print the tools this token can use and exit.\nRequires Node.js 22 or later.");
} else if (args.length === 1 && args[0] === "--list-tools") {
  try {
    const tools = await listTools(configuration(process.env));
    if (!tools.length) console.log("No tools are available to this token.");
    for (const tool of tools) console.log(toolLine(tool));
  } catch (error) {
    console.error(error instanceof BridgeError ? error.message :
      "Proofline MCP: could not list tools. Check PROOFLINE_TOKEN and PROOFLINE_BASE_URL.");
    process.exitCode = 1;
  }
} else if (args.length === 1 && args[0] === "--version") {
  console.log(JSON.parse(readFileSync(new URL("../package.json", import.meta.url))).version);
} else if (args.length) {
  console.error("Unknown arguments. Run proofline-mcp --help.");
  process.exitCode = 1;
} else {
  try {
    const config = configuration(process.env);
    process.exitCode = await bridge(process.stdin, process.stdout, process.stderr, config);
    process.stdin.destroy();
  } catch {
    console.error("Proofline MCP configuration invalid. Set PROOFLINE_TOKEN and use an HTTPS origin for PROOFLINE_BASE_URL.");
    process.exitCode = 1;
  }
}
