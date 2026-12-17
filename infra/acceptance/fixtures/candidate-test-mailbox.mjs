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

export function candidateTestMailbox({ command, mailbox, since, wait = sleep, now = Date.now, invoke = input => call(command, input) }) {
  const address = mailbox.trim().toLowerCase();
  let last = { at: -Infinity, mail: [] };
  const list = async () => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await invoke({ op: "list", by: "lead" });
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
  /** Answer the exact original and verify its returned Message-ID in the role mailbox. */
  const reply = async ({ replyTo, text }) => {
    const originals = (await read()).filter(email => email.id === replyTo);
    const original = originals.length === 1 ? originals[0] : undefined;
    if (!original?.message_id || !original.thread_id || !original.eaccount)
      throw Error("The candidate's original email identity is unobserved; no answer sent.");
    const sentAt = now() - 60_000;
    const receipt = await invoke({ op: "answer", role_email_id: replyTo, text });
    if (receipt.path !== "reply" || receipt.parentMessageId !== original.message_id || !receipt.messageId)
      throw Error("The candidate reply's exact parent or message identity is unconfirmed; it was not sent again.");
    for (let attempt = 0; attempt < 9; attempt += 1) {
      await wait(LIST_EVERY_MS);
      const arrived = (await read()).filter(email =>
        email.ue_type === 2 && String(email.lead).toLowerCase() === address &&
        Date.parse(email.timestamp_created) >= sentAt && email.message_id === receipt.messageId &&
        email.thread_id === original.thread_id && email.eaccount === original.eaccount &&
        email.campaign_id === original.campaign_id);
      if (arrived.length === 1) return { ...arrived[0], answeredBy: receipt.path, replyParentMessageId: receipt.parentMessageId };
    }
    throw Error("The role mailbox did not show the exact candidate answer within three minutes; it was not sent again.");
  };
  return { address, read, reply };
}
