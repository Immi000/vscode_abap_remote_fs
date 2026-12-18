/**
 * Marks work done on behalf of an AI agent that runs on its own: MCP clients, Agent Chat agents
 * and the heartbeat. The person at the keyboard might not be the one who triggered it, so the
 * write policy never offers these callers its "Allow once" dialog.
 */
import { AsyncLocalStorage } from "async_hooks"

export type AgentSource = "mcp" | "agent-chat" | "heartbeat"

const agentContext = new AsyncLocalStorage<AgentSource>()

export function runAsAgent<T>(source: AgentSource, fn: () => T): T {
  return agentContext.run(source, fn)
}

/** The agent the current call runs for, undefined for Copilot and manual actions */
export function agentSource(): AgentSource | undefined {
  return agentContext.getStore()
}
