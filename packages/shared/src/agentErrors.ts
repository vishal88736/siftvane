/** Plain-language explanations of agent error codes, shared by the web console and MCP tool results. */
export const agentErrorMessages: Record<string, string> = {
  AI_MODEL_UNAVAILABLE: 'The AI model could not be reached, so no agent was created. Start your model (for Ollama: run "ollama serve") or check the API key, then try again.',
  AI_PLAN_UNUSABLE: 'The AI model could not turn this request into a workable plan. Try rephrasing it, or use a larger model.',
  AI_PLAN_CHECK_UNAVAILABLE: 'The workflow could not be checked. Try creating the agent again.',
  AI_PROVIDER_REQUIRED: 'Use your connected MCP client to compose and submit an agent plan.',
  AGENT_PLAN_RETIRED: 'This agent was made with an older built-in workflow that no longer exists. Remove it and describe the job again.',
  PLANNER_ACTION_DROPPED: 'A requested action could not be planned. Every email recipient must be written in the request itself.',
  PLANNER_ACTION_UNSUPPORTED: 'Part of this request needs an app or action that is not connected.',
  PLANNER_PROGRAM_INVALID: 'The workflow steps are invalid. Check each step\'s fields and that every "from" names an earlier step.',
  MCP_MODEL_STEP_UNAVAILABLE: 'This workflow has AI steps (extract, classify, branch, replies or meetings), but no AI model is configured on the Siftvane server.',
  MCP_SCOPE_REQUIRED: 'The MCP token is missing a permission this workflow needs. Mint a token with the required scopes.',
  MAIL_NOT_FINISHED: 'Some emails could not be handled in this one-time run (the AI answer was unusable or a limit was reached). Run the agent again to finish them.',
  BRANCH_MODEL_UNAVAILABLE: 'A branch step needs the AI model, and it did not answer. Check the model and run the agent again.',
  CURSOR_MODEL_UNAVAILABLE: 'The AI model did not answer while reading new mail. The agent will retry.',
  TOOL_CALL_FAILED: 'A connected tool failed. Open the execution log for details.',
  TOOL_NOT_AVAILABLE: 'A tool in this workflow is unavailable. Check its connection in Apps.',
  TOOL_VALUE_MISSING: 'A connected tool needed a value that the earlier steps did not provide.',
  TEMPLATE_UNFILLED: 'A step used a {{field}} that no earlier step produced.',
  INVALID_TOOL_ARGUMENTS: 'A connected tool rejected the arguments it was given. Open the execution log for details.',
  TOOL_APPROVAL_CLOSED: 'A connected tool call was rejected or expired in the Approval Inbox.',
  MEETING_SCHEDULING_REQUIRES_AI: 'Meeting scheduling needs an AI model. Configure one in Settings.',
  KILL_SWITCH_ACTIVE: 'The emergency stop is on. Restart agents to continue.',
};

/** A readable message for an error code; unknown codes are shown as words. */
export function agentErrorMessage(code: string) {
  return agentErrorMessages[code] ?? code.replace(/_/g, ' ').toLowerCase().replace(/^./, (char) => char.toUpperCase());
}
