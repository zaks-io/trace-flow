import type { RecapToolActivity } from './recapSchema';

// Tool names as Claude Code, Codex, Cursor, Antigravity and Muse Code report them.
const TOOLS_BY_ACTIVITY: Record<
  Exclude<RecapToolActivity, 'connected' | 'other'>,
  readonly string[]
> = {
  command: [
    'bash',
    'bashoutput',
    'exec',
    'exec_command',
    'killshell',
    'local_shell',
    'run_command',
    'run_terminal_cmd',
    'shell',
    'shell_command',
    'write_stdin',
  ],
  read: [
    'list_dir',
    'ls',
    'notebookread',
    'read',
    'read_file',
    'read_many_files',
    'view_file',
    'view_image',
  ],
  search: ['codebase_search', 'file_search', 'find_by_name', 'glob', 'grep', 'grep_search'],
  edit: [
    'apply_patch',
    'create_file',
    'delete_file',
    'edit',
    'edit_file',
    'multi_replace_file_content',
    'multiedit',
    'notebookedit',
    'replace_file_content',
    'search_replace',
    'write',
    'write_file',
    'write_to_file',
  ],
  delegate: [
    'agent',
    'close_agent',
    'invoke_subagent',
    'resume_agent',
    'send_input',
    'send_message',
    'sendmessage',
    'spawn_agent',
    'task',
    'taskoutput',
    'wait_agent',
  ],
  web: ['read_url_content', 'search_web', 'web_search', 'webfetch', 'websearch'],
};

const ACTIVITY_BY_TOOL = new Map(
  Object.entries(TOOLS_BY_ACTIVITY).flatMap(([activity, tools]) =>
    tools.map((tool) => [tool, activity as RecapToolActivity] as const),
  ),
);

/** What kind of work a tool call was. MCP tools carry their server's name as `mcp__server__tool`. */
export function classifyTool(toolName: string): RecapToolActivity {
  const name = toolName.toLowerCase();
  if (name.startsWith('mcp__') || name === 'call_mcp_tool') return 'connected';
  return ACTIVITY_BY_TOOL.get(name) ?? 'other';
}
