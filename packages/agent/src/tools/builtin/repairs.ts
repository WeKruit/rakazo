import { textContentArg } from "@rakazo/adapters/modules/tool-text";

// Argument repairs moved from session-tools.ts (`toAgentTool` `prepareArguments`), one per tool:
// a model's slip is mended before the schema check instead of failing the call. The ask_user,
// request_takeover and request_secret repairs moved into cards.ts with their tools.

type Args = Record<string, unknown>;

export const ARGUMENT_REPAIRS: Readonly<Record<string, (raw: Args) => Args>> = {
  write_file: (raw) => ({
    ...(raw.path === undefined ? {} : { path: String(raw.path) }),
    ...(Object.hasOwn(raw, "content") ? { content: textContentArg(raw.content, "") } : {}),
    ...(Object.hasOwn(raw, "artifactId") ? { artifactId: raw.artifactId } : {}),
  }),
  computer_act: (raw) => ({
    actions: Array.isArray(raw.actions) ? raw.actions : [],
    observe: raw.observe === undefined ? true : Boolean(raw.observe),
    settle_ms: Number(raw.settle_ms ?? 350),
  }),
  list_files: (raw) => ({ path: String(raw.path ?? "") }),
  read_file: (raw) => ({ path: String(raw.path ?? "") }),
  open_path: (raw) => ({ path: String(raw.path ?? "") }),
  launch_app: (raw) => ({
    application: String(raw.application ?? ""),
    uri: raw.uri ? String(raw.uri) : "",
  }),
  shell: (raw) => ({
    command: String(raw.command ?? ""),
    // The tool chooses the bot-scoped default, including Team workspaces.
    ...(raw.cwd ? { cwd: String(raw.cwd) } : {}),
  }),
  spawn_bot: (raw) => ({
    name: String(raw.name ?? ""),
    title: raw.title ? String(raw.title) : "",
    instructions: raw.instructions ? String(raw.instructions) : "",
    prompt: raw.prompt ? String(raw.prompt) : "",
    // An unset mode stays unset: the schema allows only its named modes.
    ...(raw.computer_mode ? { computer_mode: String(raw.computer_mode) } : {}),
  }),
  update_bot: (raw) => {
    const notifyRaw = raw.notifyOnFinish ?? raw.notify_on_finish;
    return {
      ...(raw.name !== undefined ? { name: String(raw.name) } : {}),
      ...(raw.title !== undefined ? { title: String(raw.title) } : {}),
      ...(raw.description !== undefined ? { description: String(raw.description) } : {}),
      ...(raw.color !== undefined ? { color: String(raw.color) } : {}),
      ...(raw.artifact_id !== undefined ? { artifact_id: String(raw.artifact_id) } : {}),
      ...(raw.use_attached_image !== undefined
        ? { use_attached_image: raw.use_attached_image }
        : {}),
      ...(notifyRaw !== undefined ? { notifyOnFinish: notifyRaw } : {}),
    };
  },
  create_space: (raw) => ({ name: String(raw.name ?? "") }),
  archive_bot: (raw) => ({
    confirm_name: String(raw.confirm_name ?? raw.confirmName ?? ""),
    bot_id: raw.bot_id ? String(raw.bot_id) : raw.botId ? String(raw.botId) : "",
  }),
};
