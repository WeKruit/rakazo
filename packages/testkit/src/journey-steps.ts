import { expect } from "vitest";
import type { ModelEmulatorRequest, ModelEmulatorStep } from "./model-emulator.js";

// Model turns the product journeys script on the model emulator (journeys.postgres.test.ts):
// the calls and replies a model makes, and assertions on what the model was sent.

/** The model's text reply; `check` asserts what the model was sent. */
export function reply(
  text: string,
  check?: (request: ModelEmulatorRequest) => void,
): ModelEmulatorStep {
  return { expect: (request) => check?.(request), response: { type: "text", text } };
}

let callSeq = 0;
/** A tool call id no other scripted call uses. */
export function callId(name: string) {
  return `call-${name}-${++callSeq}`;
}
/** The model's tool call; `check` asserts what the model was sent. */
export function call(
  name: string,
  args: Record<string, unknown>,
  check?: (request: ModelEmulatorRequest) => void,
): ModelEmulatorStep {
  return {
    expect: (request) => check?.(request),
    response: { type: "tool", id: callId(name), name, arguments: args },
  };
}

/** Asserts that the model was sent this text: the person's words or a tool's result. */
export function sees(text: string) {
  return (request: ModelEmulatorRequest) => {
    expect(JSON.stringify(request.messages)).toContain(text);
  };
}

/** The latest tool result the model was sent, parsed when it is JSON. */
export function lastToolResult(request: ModelEmulatorRequest): unknown {
  const content = String(request.messages.findLast((m) => m.role === "tool")?.content ?? "");
  try {
    return JSON.parse(content);
  } catch {
    return content;
  }
}

/** A file write the person asked for, then the reply once it is saved. */
export function writes(file: string, content: string, asked: string): ModelEmulatorStep[] {
  return [
    call("write_file", { path: file, content }, sees(asked)),
    reply(`Saved ${file}.`, (request) =>
      expect(lastToolResult(request)).toMatchObject({ ok: true, path: file }),
    ),
  ];
}

export const signInAsk = "install the gsc cli and sign in";
/** The bot hands the person the screen for a sign-in. */
export const signInTakeover = call(
  "request_takeover",
  { reason: "Sign in to continue. Protected input stays off the thread." },
  sees(signInAsk),
);

export const loginSkipped = reply(
  "The login was skipped; continuing without treating it as done.",
  sees("The user skipped the login"),
);

export const crmAsk = "write this to the destination crm as a note";
/** The connected destination's write tool, as the model is offered it. */
export const DESTINATION_WRITE = "destination_write";
export function wroteNote(request: ModelEmulatorRequest) {
  expect(JSON.stringify(lastToolResult(request))).toContain("rec-");
}
/**
 * A note written through the connected destination: the call shows its send card and ends the
 * turn; once the person confirms, the call runs in the answer's run and its result is the call's
 * (session-host.ts `RunApprovedCall`), and the bot replies.
 */
export function destinationNote(asked: string): ModelEmulatorStep[] {
  return [
    call(
      DESTINATION_WRITE,
      { collection: "notes", title: "Rakazo result", body: asked },
      sees(asked),
    ),
    reply("Saved the note.", wroteNote),
  ];
}

/**
 * One request of a turn several bots run at once: answered by how many tool results the turn
 * already holds (`turn[k]` after k results), so arrival order between the bots does not matter.
 * A string entry is the closing reply.
 */
export function byProgress(
  ...turn: Array<string | (() => { name: string; arguments: Record<string, unknown> })>
): ModelEmulatorStep {
  return {
    expect() {},
    response: (request) => {
      // The turn starts after the bot's last plain reply (the intro, or an earlier turn's).
      const turnStart = request.messages.findLastIndex(
        (message) => message.role === "assistant" && !message.tool_calls?.length,
      );
      const done = request.messages
        .slice(turnStart + 1)
        .filter((message) => message.role === "tool").length;
      const next = turn[Math.min(done, turn.length - 1)]!;
      if (typeof next === "string") return { type: "text", text: next };
      const tool = next();
      return { type: "tool", id: callId(tool.name), ...tool };
    },
  };
}

export const cityAsk = "ask me which city to use";
/** The bot asks the person on a card, which ends its turn until they answer. */
export const askCity = call(
  "ask_user",
  { question: "Which city should I use?", options: ["Berlin", "Seoul", "Toronto", "Lisbon"] },
  sees(cityAsk),
);
export const keepWorkingAsk = "keep working until I stop you";
/**
 * The model keeps its stream open until the run is stopped. Stop the run only once `opened`
 * resolves: a run stopped before its model call leaves this step to the next turn, whose history
 * still holds the ask, and that turn then hangs on the open stream.
 */
export function keepWorking(): { step: ModelEmulatorStep; opened: Promise<void> } {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return {
    step: {
      expect: sees(keepWorkingAsk),
      response: { type: "hold", text: "Working on it.", onOpen: open },
    },
    opened,
  };
}
