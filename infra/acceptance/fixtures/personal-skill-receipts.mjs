/** Match the SDK's assigned identifier to a native call in the same session. */
export function personalSkillReceipts(entries, published) {
  const assigned = new Set();
  const calls = [];
  for (const { body } of entries) {
    const content = body?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (body.type === "user" && block.type === "text") {
        let context;
        try {
          context = JSON.parse(block.text);
        } catch {
          continue;
        }
        for (const item of context?.currentPersonalSkills ?? []) {
          if (item.name === published.name && item.revision === published.revision)
            assigned.add(item.skill);
        }
      }
      if (body.type === "assistant" && block.type === "tool_use" && ["Read", "Skill"].includes(block.name))
        calls.push({ id: block.id, name: block.name, input: block.input });
    }
  }
  const matching = calls.filter(({ name, input }) =>
    [...assigned].some(id =>
      name === "Skill" ? input?.skill === id :
        input?.file_path?.endsWith("/skills/" + id.split(":").at(-1) + "/SKILL.md"),
    ),
  );
  return { assigned: [...assigned], calls, matching };
}
