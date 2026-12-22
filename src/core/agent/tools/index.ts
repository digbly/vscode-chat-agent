/**
 * Built-in tool catalog for the MVP agent.
 *
 * Each tool is one `ToolSpec` carrying its schema, handler, permission
 * classification, timeout and summary; `createToolRuntime` derives both the
 * advertised schemas and dispatch from this single list.
 */

import type { ToolSpec } from "../types";
import { FILE_TOOLS } from "./fileTools";
import { MISC_TOOLS } from "./miscTools";
import { SEARCH_TOOLS } from "./searchTools";
import { SHELL_TOOLS } from "./shellTools";

export const BUILTIN_TOOLS: ToolSpec[] = [...FILE_TOOLS, ...SEARCH_TOOLS, ...SHELL_TOOLS, ...MISC_TOOLS];

export const BUILTIN_TOOL_NAMES: readonly string[] = BUILTIN_TOOLS.map((tool) => tool.name);

export { FILE_TOOLS, SEARCH_TOOLS, SHELL_TOOLS, MISC_TOOLS };
