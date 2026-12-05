/** Only the recruiter's explicit field answers can become a structured decision. */
export function recruiterFormAnswer(schema, text, fields) {
  const properties = Object.entries(schema.properties ?? {});
  const values = fields ?? Object.fromEntries(String(text).split("\n").flatMap(line => {
    const at = line.indexOf(":");
    return at > 0 ? [[line.slice(0, at).trim(), line.slice(at + 1).trim()]] : [];
  }));
  if (!values || typeof values !== "object" || Array.isArray(values)) return null;
  const content = {};
  for (const [name, field] of properties) {
    let value = values[name] ?? values[field.title];
    if (value === undefined && properties.length === 1 && fields === undefined) value = text;
    if (value === undefined || value === "") {
      if (schema.required?.includes(name)) return null;
      continue;
    }
    const choices = field.enum ?? field.oneOf?.map(option => option.const);
    if (choices && !choices.includes(value)) return null;
    if (field.type === "boolean" && typeof value !== "boolean") return null;
    if (["integer","number"].includes(field.type) &&
        (typeof value !== "number" || !Number.isFinite(value) ||
         (field.type === "integer" && !Number.isInteger(value)))) return null;
    if (field.type === "array" && !Array.isArray(value)) return null;
    content[name] = value;
  }
  return Object.keys(content).length ? { action: "accept", content } : null;
}

/** Operate the same labeled controls the user can see. Leave any unanswered field alone. */
export async function fillRecruiterForm(card, schema, content) {
  const form = card.locator("form").filter({has: card.page().locator("fieldset")}).first();
  if (!await form.isVisible()) return false;
  for (const [name, value] of Object.entries(content)) {
    const field = schema.properties[name];
    const label = field.title ?? name;
    const group = form.getByRole("group", {name: label, exact: true}).or(
      form.getByRole("group", {name: label + " *", exact: true}),
    );
    if (await group.count() !== 1) return false;
    if (Array.isArray(value)) {
      for (const item of value) {
        const option = field.items?.anyOf?.find(option => option.const === item);
        await group.getByRole("checkbox", {name: option?.title ?? String(item),exact:true}).check();
      }
    } else if (field.type === "boolean") {
      await group.getByRole("checkbox").setChecked(value);
    } else if (await group.locator("select").count()) {
      const options = field.enum ?? field.oneOf.map(option => option.const);
      const index = options.indexOf(value);
      if (index < 0) return false;
      await group.locator("select").selectOption(String(index));
    } else await group.locator("input, textarea").fill(String(value));
  }
  const submit = form.locator('button[type="submit"]').first();
  if (!await submit.isEnabled()) return false;
  await submit.click();
  return true;
}
