// What an agent's JSON lines say, in one shape. Pure: agent.ts draws it.
export type AgentId = "claude" | "codex" | "agy" | "opencode";
export type AgentEvent =
  | { kind: "session"; id: string }
  | { kind: "text"; text: string; part?: string } // texts of one `part` are pieces of one message
  | { kind: "tool"; text: string }
  | { kind: "error"; text: string };

type Json = Record<string, any>;

/** "Edit main.tex": the tool, and the file, pattern or command it was given. */
function tool(name: string, input: Json, root: string): AgentEvent {
  const what = ["file_path", "filePath", "path", "TargetFile", "AbsolutePath", "pattern", "command", "CommandLine"].map((k) => input?.[k]).find((v) => typeof v === "string") ?? "";
  return { kind: "tool", text: `${name} ${what}`.split(`${root}/`).join("").split(`${root}\\`).join("").trim() };
}

/** Reads one line `agent` printed; `root` is the project's folder. A line that says nothing for the reader gives []. */
export function readLine(agent: AgentId, line: string, root: string): AgentEvent[] {
  let e: Json;
  try {
    e = JSON.parse(line);
  } catch {
    return []; // a warning between the lines
  }
  if (!e || typeof e !== "object") return [];
  const text = (t: unknown, part?: string): AgentEvent[] => (typeof t === "string" && t ? [{ kind: "text", text: t, part }] : []);
  const error = (t: unknown): AgentEvent[] => [{ kind: "error", text: typeof t === "string" && t ? t : "The agent failed" }];
  const session = (id: unknown): AgentEvent[] => (typeof id === "string" ? [{ kind: "session", id }] : []);
  switch (agent) {
    case "claude":
      if (e.type === "system" && e.subtype === "init") return session(e.session_id);
      if (e.type === "assistant") return (e.message?.content ?? []).flatMap((c: Json) => (c.type === "text" ? text(c.text) : c.type === "tool_use" ? [tool(c.name, c.input, root)] : []));
      if (e.type === "result" && e.is_error) return error(e.result ?? e.errors?.join("\n"));
      return [];
    case "codex": {
      if (e.type === "thread.started") return session(e.thread_id);
      if (e.type === "turn.failed") return error(e.error?.message);
      if (e.type === "error") return error(e.message);
      if (e.type !== "item.completed") return [];
      const i: Json = e.item ?? {};
      if (i.type === "agent_message") return text(i.text);
      if (i.type === "command_execution") return [tool("Run", i, root)];
      if (i.type === "file_change") return (i.changes ?? []).map((c: Json) => tool("Edit", c, root));
      return [];
    }
    case "agy": {
      if (e.event === "init") return session(e.conversation_id);
      if (e.event === "result") return e.result?.status === "ERROR" ? error(e.result.error) : [];
      const s: Json = e.step_update ?? {};
      if (s.step_type === "agent_response") return text(s.text_delta, String(s.step_index));
      if (s.step_type === "tool" && s.state === "DONE") return [tool(s.tool_name ?? "tool", s.tool_info?.parameters, root)];
      return [];
    }
    case "opencode": {
      const s = session(e.sessionID);
      if (e.type === "text") return [...s, ...text(e.part?.text)];
      if (e.type === "tool_use") return [...s, tool(`${e.part?.tool}${e.part?.state?.status === "error" ? " (refused)" : ""}`, e.part?.state?.input, root)];
      if (e.type === "error") return [...s, ...error(e.error?.message ?? e.error?.data?.message)];
      return s;
    }
  }
}
