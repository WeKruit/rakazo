// The one test mailbox of our own that answers as a candidate on the shared stage (user decision
// 2026-12-17; P17 names it). The mail service key never reaches this process: every call runs in the
// play's Sandbox (infra/modal/branch_backend.py --instantly-call), which lists only mail to or from
// that mailbox and replies only from it. Records are the role mailbox's own copies, the shape the
// emulated outreach service returns, so the candidate actors read them unchanged.
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

function call(command, input) {
  const [program, ...args] = command.split(" ").filter(Boolean);
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0
        ? resolve(JSON.parse(out))
        : reject(Error(`The candidate test mailbox call failed: ${err.trim().split("\n").at(-1)?.slice(0, 200)}`)),
    );
    child.stdin.end(JSON.stringify(input));
  });
}

// The mail service lists at most 20 times a minute per workspace, shared with production
// (a play polling every few seconds got 429 on 12-17), so a play lists at most every 20 s and
// waits out a 429 before trying again.
const LIST_EVERY_MS = 20_000;

export function candidateTestMailbox({ command, mailbox, since, wait = sleep, now = Date.now }) {
  const address = mailbox.trim().toLowerCase();
  let last = { at: -Infinity, mail: [] };
  const list = async () => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await call(command, { op: "list", by: "lead" });
      } catch (error) {
        if (attempt >= 3 || !/\b429\b/.test(error.message)) throw error;
        await wait(30_000);
      }
    }
  };
  /** The role mailboxes' copies of this play's mail with the candidate, oldest first. */
  const read = async () => {
    if (now() - last.at < LIST_EVERY_MS) return last.mail;
    const mail = (await list())
      .filter((email) => Date.parse(email.timestamp_created) >= since)
      .sort((a, b) => Date.parse(a.timestamp_created) - Date.parse(b.timestamp_created));
    last = { at: now(), mail };
    return mail;
  };
  /**
   * Answers the role's email `replyTo` (in the candidate's own copy's thread, or as a single send
   * back with "Re:"), then waits up to three minutes, one list call every 15 s (the provider's list
   * limit is shared), for the role mailbox's copy of the answer, which it returns.
   */
  const reply = async ({ replyTo, text }) => {
    const sentAt = Date.now() - 60_000;
    const { path } = await call(command, { op: "answer", role_email_id: replyTo, text });
    for (let attempt = 0; attempt < 9; attempt += 1) {
      await wait(LIST_EVERY_MS);
      const arrived = (await read()).filter(
        (email) => email.ue_type === 2 && String(email.lead).toLowerCase() === address && Date.parse(email.timestamp_created) >= sentAt,
      );
      if (arrived.length) return { ...arrived.at(-1), answeredBy: path };
    }
    throw Error(`The role mailbox did not show the candidate's answer (${path}) within three minutes.`);
  };
  return { address, read, reply };
}
