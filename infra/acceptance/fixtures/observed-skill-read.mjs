/** Match a model-initiated read to its successful SDK tool result and the signed skill text. */
export function observedSkillRead(messages, skill, body, sinceText) {
  const blocks = messages.flatMap(({ role, content }) =>
    (typeof content === "string" ? [{ type: "text", text: content }] : (content ?? [])).map(
      (block) => ({ role, ...block }),
    ),
  );
  const start = sinceText
    ? blocks.findIndex(
        (block) => block.role === "user" && block.type === "text" && block.text.includes(sinceText),
      )
    : 0;
  if (start < 0) return false;
  const nativeName = "kruit-recruiting:" + skill.toLowerCase().replaceAll(" ", "-");
  const ids = new Set();
  let loaded = false;
  for (const block of blocks.slice(start)) {
    if (block.role === "assistant" && block.type === "tool_use") {
      if (
        (block.name === "Skill" && block.input?.skill === nativeName) ||
        (block.name === "mcp__recruiting__read_file" &&
          block.input?.path === `skills/${skill}/SKILL.md`)
      )
        ids.add(block.id);
    } else if (
      block.role === "user" &&
      block.type === "tool_result" &&
      ids.has(block.tool_use_id) &&
      !block.is_error
    ) {
      const text =
        typeof block.content === "string"
          ? block.content
          : (block.content ?? []).map((part) => part.text ?? "").join("\n");
      if (text.includes(body) || text.includes(JSON.stringify(body).slice(1, -1))) return true;
      loaded = true;
    } else if (
      loaded &&
      block.role === "user" &&
      block.type === "text" &&
      block.text.includes(body)
    ) {
      return true;
    }
  }
  return false;
}
