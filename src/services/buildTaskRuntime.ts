/**
 * Whether an agent's runtime can carry a build task.
 *
 * A build specialist reads the project, edits files and hands in its report only through
 * Alpha's task tools (an MCP server per run). Measured 2026-11-30 against agy 1.5.20 in Alpha's
 * managed home: in headless print mode agy starts no MCP server at all, whether it is given the
 * run's settings file or its own ~/.gemini/config/mcp_config.json, in plan, accept-edits and
 * default modes (auto is not offered to every account). The model then never sees
 * project_submit_work, wanders with its own tools, and the attempt is rejected or times out.
 * Until agy runs MCP servers headless, builds go to agents on other runtimes; chat is unaffected.
 */
export function buildTaskRuntimeProblem(provider: string | undefined): string | undefined {
  return provider === 'Antigravity' || provider === 'Google Gemini'
    ? 'Antigravity cannot use Alpha\'s task tools in a build yet (its headless mode starts no tool servers), so it could not read the project or hand in its work. Give this agent another runtime to use it in builds.'
    : undefined;
}

