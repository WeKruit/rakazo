import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  EffectApprovalAnsweredPayloadSchema,
  EVENT_FORMAT_VERSION,
  MessageBlock,
  PRODUCT_EVENT_PAYLOAD_SCHEMAS,
  ProductEventType,
} from "./events.js";

// Messages and events are stored forever and replayed into every later run. A change to their
// shape must keep old rows readable: when the hash changes, check that rows written before the
// change still parse (add them to OLD_ROWS), bump EVENT_FORMAT_VERSION and add its hash here.
// Earlier versions stay listed so a hash can never be reused under a new number.
const GOLDEN_BY_VERSION: Record<number, string> = {
  1: "086577d14d7f578e997849d69416dfb8f7d0282c59cfbcf192e2a77c28f047fa",
  2: "531ad276e3d4642ccb095e1d219940e85021bb4946c73eac42a3a2afc49c7152",
  // 3: bot_message_received may name the conversation its outcome returns to (role team delegation).
  3: "fa2f7a5998cb406ab33cf7a0a7c99df8eea287fc1a4a44535c82b8b095c3c910",
  // 4: the stop line's meta block gained an optional resume flag.
  4: "e5fb1f5bdce0327c356b5755665325683a933ca888493349e2f82996a7e1a54d",
  // 5: optional thinkingSince on progress blocks and thread.progress, thinkingMs on usage.
  5: "7003e699db5f8e489fd6539a5bea33fc33f3f18bdbb86d64af36988e91648563",
  // 6: thread.suggestion, a live-only guess at the user's next message.
  6: "0bd043f12c8e8d6d8596eed263ace437610f90f6bae258354dd5ca4130ceb805",
  // 7: optional activity and detail on steps and pending tool calls (specific step labels).
  7: "2fc5725ccacec492105af88ca7f2a4dffff499de8284794d58090ba9f66ed3e2",
  // 8: optional multiple flag on ask blocks (multi-select options).
  8: "8e3ec5f2106a6e1fed52867abd4c4155253198d28e74738a06a2f28b6bb81031",
  // 9: role_link block (a card that opens a role's conversation).
  9: "b574260f2cac866fe0f8f8d3cb8363b20c74feeea9772c4d60a66e0263ef00c3",
  // 10: optional editable mail reply on the existing Ask block and structured Send answers.
  10: "b4ce00c4e4734c0d4d4cc573a955abaa826b86e0525a570391ab03ef7e8f108b",
  // 11: optional question flag on progress blocks (a question shown while it is written).
  11: "35e16c8b9433b4281e05b4bc11349c3453f5057fe109fa0281e63a1dcdcd21b0",
  // 12: optional card flag on thread.suggestion (a suggested answer to the waiting card).
  12: "66a18eb346137eef4e42ede4c285d884685f41eab8857b9aaa55807cdc2b70ba",
  // 13: optional interface language on user text blocks (menu names as the sender sees them).
  13: "e90ed4b7750f6a67737fc8ce1899e683947209f2f0e06c770eecc851f32a7e66",
  // 14: optional answerTarget on ask blocks (a role team's card shown in the delegating chat).
  14: "0080544f7957fff29512ddc4b5c0dd244ba91a53c0c6a5a3f2b738c4398375b7",
  // 15: a profile view's candidateKey is "sourced:<key>"; views stored as "autumn:<key>" still read.
  15: "0e016fa898d6d612cf71d65112dcaee5daadeac3f73aefbdfc774e04fb42d36a",
  // 16: a file card's source preview no longer names a local assessment (previews are added on
  // read, never stored).
  16: "cc984f209987fa0fd463736cc20ce7f0acbb57c842c17aacbaac987fc7b3d8b5",
  // 17: optional server-set facts on text blocks (a round list and its record, a card answer) and
  // on ask blocks (answered by a message typed in the chat).
  17: "8ad735f3f6ffe33efafa8105aacef93cbb5454fe0665ee9330fe2848507d24b8",
  // 18: optional openQuestions on a mail reply (the candidate's questions the recruiter never answered).
  18: "d5daefd350a8246a8171fef7019e2cf4b3aeab6107ce8458788bc980d01eea32",
  // 19: a saved email read may carry no message (a read a candidate's reply woke).
  19: "c6e572a87498808a1b0ef672441c29019e8ec7c7709093945e56d0a828eb0401",
  // 20: optional recruiterWords on bot_message_received (the words a role request hands over).
  20: "fa320ad45ca8b85a2b59a1d312749024bf16dfebcc16706647d6c5737f9ebaa5",
  // 21: optional newRole on user text blocks (sent with the New role form).
  21: "6a7e85109092733955e67a35e57fa2a6a6ecb52ad6c4385d1a5fd2fa2d320779",
  // 22: optional original SDK tool-call ID and candidate inbox ID on saved question cards.
  22: "237b3334e6fc4264610a70f3943439086087746366f4c0b4efe00c4fee484a95",
  // 23: a recruiter can identify the earlier candidate email whose role assignment changed.
  23: "2d67b611c077761f5342cb762275cf5418f1113927585adc8864c8df60f91d27",
  // 24: a reply card can include the original received email text or its marked preview.
  24: "55083aa94fc19e807730172f78f502b82f220ec784bcad81a4d64859bcbe2ed6",
  25: "da5b76f7d66c6e60c08fa42be1f80a5810fc74e05139dfd789a769c8da40c083",
  26: "8d8e96354a952814ccc3e6159487e62c2ac1a882c045bf3c14e057566fe08314",
  // 27: an answered outreach approval distinguishes permission from the later send receipt.
  27: "dc4069e0474ffd336bbc3a42aa8c02eb0325838e8eee7744f0519fc1e066f955",
  // 28: a connection card can retain addressed email drafts for review before OAuth.
  28: "9d82a7371270db37f2b4b83edf3a05fa8ab4c22487bacadff8e0b5a497e29798",
  // 29: a new role link records the request and its receiving SDK delivery.
  29: "a4bc1efc6bde6c3874b3b810a3d469cc4696364ee268e5e7a7cb660b4763ba3c",
  // 30: contact chat context accepts full references and an optional email-draft intent.
  30: "4d36f862e5c8e2c4775fe180d19210233f9f67843e301e58aa2f806720523be3",
  // 31: email approval cards may persist the reviewed recipients and subject of each draft.
  31: "f520ed96e02fd20f06a3e6f5a0aec5fcdbfb42c6ee4850b888a0e3463d2e7218",
  // 32: optional selected résumé receipt carried into the assigned role.
  32: "8d6d1072fa6817006cc1dacf30983ae055c53f783127e929173c37fccef314ec",
  // 33: optional device time zone on user text blocks (times stated on the sender's clock).
  33: "7910c5e7c1ffef10e3dc59aa8012281ed1bf55f75c230d5a39479a0950018e39",
  // 34: optional person on role_link (a card that opens one person in their role at a tab).
  34: "bc8c4fcf4e56be6802266eeed91b8352e5821d95c833c03b1561cf27e9d470a9",
  // 35: optional body on an ask block's reviewed emails (the card quotes the email as written).
  35: "947a2fb6282979a9b294e0955036eba74f0ecef7ccdd7a3532b460ffca699a0f",
  // 36: optional instructions to the assistant quoted from a mail reply's original.
  36: "c4bc1a0434c86852ce995a93d6aaddf2988a8128790b7c625802b696df050ad8",
  // 37: optional standingSend on ask blocks (the recruiter's per-role don't-ask-again choice on a send card).
  37: "a7e8522720bb57285fa9f7fa3a0794607cacec625e52809274b4453edb1710f3",
  // 38: optional heldOpen on ask blocks (a question the agent kept working beside; open until answered).
  38: "f286ffefd5896e8574688363ba8fe6fea0045ca7bfc573e8599a19ff79ce32ec",
  // 39: optional proposedTimes on a mail reply (times held privately on the recruiter's calendar once sent).
  39: "0c25b29b738afd7ebbce11da83c1364aa830a248c24a7979b28ab00295433fcf",
  40: "6d1af826099e62d2aae69481a331c5c93de71309d2dd50fe548741a3cc42df61",
  // 41: optional direction on a mail reply's original (the person wrote it, or this mailbox did).
  41: "87f1990c99e93582f322d78d8141f43d23e0507a750402bfd07b6e044215bd8c",
  // 42: optional description on an ask block's choices (what picking it means; AskUserQuestion).
  42: "397af028b12f27485e7fc46770ac77d4f8d7d495b85d66dbc1797a2871d0f793",
  // 43: optional notice on an ask block's reviewed emails (why a looked-up address may be wrong).
  43: "807a15ccef6332de5160de90b4de1bd6c72fc1b993774348037629e9436d55e0",
  // 44: interview_outcome block, the outcome card a role posts after one of its interviews ends.
  44: "8dad779be84c674aef2f9562a4f0bafe76052444cfbbff9cb6552a91caf05068",
  // 45: optional suggestedReply on ask blocks (an editable predicted answer, never an answer).
  45: "eac0eb2e8592c30023ce1d3c2bb222e87ce4e34d75aae303cc54ea5630047025",
  // 46: optional from, step and daysAfter on an ask block's reviewed emails (the mail preview).
  46: "858ae7cb16493084bfa3aa9f7135f60f3043a4bc8ec7e6a2f4c6f155e844e213",
  // 47: role_emails block, a role's emails shown in its chat as they were just saved.
  47: "09f468a7ec3ca0363582593301ba2374c51e9198fffabafd888edc59889b439c",
  // 48: optional replyOptions on a mail reply (complete alternative replies the recruiter picks from).
  48: "e4c3a70fcfdfbfb3c32fc31aafc968551d6e5bdb181ca9334955ba047b00c1c1",
  // 49: optional fromName on a mail reply (the sender name shown instead of the address).
  49: "5f1a1e03c49cb8309fc6f58ce0ed491db08e9e6c7dbec7ca78c328f3a39a4c0e",
  // 50: optional exclusion summary on the reviewed send card.
  50: "6675a7fa08dd52c7ee144304603a3ca8ef3c8763dfcc50ba91712e38ee834dcf",
  // 51: messages may carry the ordered candidate keys selected in this role.
  51: "718853851aa9c704f7b2cfab6fe4087294e72cc1e1b6779f7a661058164f73ea",
  // 52: expose the existing nonblank ID check as a pattern. Stored ID values are unchanged.
  52: "3a5691c41264e37f71edeb5e6bbc8a908ca28409e7ea112d3daf615f8cb70461",
};

const OLD_ROWS: unknown[] = [
  {
    kind: "text",
    text: "These are good examples.",
    recruitingFeedback: {
      roleId: "role-1",
      roleRevisionId: "revision-1",
      expectedRoleRevision: 1,
      candidateKeys: ["sourced:one", "sourced:two"],
      choice: "good_example",
    },
  },
  { kind: "text", text: "Show the draft", recruitingContext: {
    roleTitle: "Engineer", contact: { name: "Taylor", reference: "contact-1", intent: "email_draft" },
  } },
  {
    kind: "ask", text: "Send the draft?", status: "pending", approvalEffectId: "before-summary",
    reviewedEmails: [{ to: ["a@example.test"], subject: "Interview", body: "Hello" }],
    actions: [{ id: "allow", label: "Send" }, { id: "deny", label: "Cancel" }],
  },
  {
    kind: "ask", text: "Approve these two emails?", status: "answered", answer: "deny",
    toolCallId: "gmail-batch", approvalEffectId: "reviewed-batch",
    actions: [{ id: "allow", label: "Send" }, { id: "deny", label: "Cancel" }],
  },
  { kind: "text", text: "Open this contact", recruitingContext: { contact: { name: "Example", reference: "contact:example" } } },
  { kind: "text", text: "Read my résumé", recruitingContext: { materialReview: { action: "review_resume", roleId: "role", candidateKey: "crm:example", materialReceiptId: "mail-receipt" } } },
  {
    kind: "ask",
    text: "Connect Gmail",
    connection: { serverId: "gmail", name: "Gmail", reason: "Send the recruiting email." },
    status: "answered",
    answer: "connected",
  },
  {
    kind: "ask",
    text: "Confirm the first email",
    approvalEffectId: "legacy-activation",
    status: "answered",
    answer: "allow",
    actions: [
      { id: "allow", label: "Confirm and send" },
      { id: "deny", label: "Cancel" },
    ],
  },
  {
    kind: "ask",
    text: "Send this reply?",
    status: "pending",
    approvalEffectId: "original-effect",
    actions: [
      { id: "allow", label: "Send" },
      { id: "deny", label: "Discard" },
    ],
    mailReply: {
      from: "role@example.test",
      to: ["person@example.test"],
      cc: [],
      bcc: [],
      subject: "Re: Role",
      body: "Thank you for your reply.",
      inReplyTo: {
        emailId: "received-email",
        sourceId: "source-mailbox",
        threadId: "mail-thread",
        subject: "Role",
        sender: "person@example.test",
      },
      status: "needs_approval",
      sentAt: null,
    },
  },
  {
    kind: "ask",
    text: "Send this reply?",
    status: "answered",
    answer: "allow",
    approvalEffectId: "original-effect",
    actions: [
      { id: "allow", label: "Send" },
      { id: "deny", label: "Discard" },
    ],
    mailReply: {
      from: "role@example.test",
      to: ["person@example.test"],
      cc: [],
      bcc: [],
      subject: "Re: Role",
      body: "Thank you for your reply.",
      inReplyTo: {
        emailId: "received-email",
        sourceId: "source-mailbox",
        threadId: "mail-thread",
        subject: "Role",
        sender: "person@example.test",
      },
      status: "sent",
      sentAt: "2026-11-30T12:00:00Z",
    },
  },
  {
    kind: "ask",
    text: "Which role is this email about?",
    candidateMailInboxId: "original-inbox",
    actions: [
      { id: "platform", label: "Platform Engineer" },
      { id: "analytics", label: "Analytics Engineer" },
    ],
    status: "answered",
    answer: "analytics",
  },
  { kind: "text", text: "Found ten people for the role." },
  { kind: "handoff", fromBotId: "bot-a", toBotId: "bot-b", text: "Find ten people." },
  { kind: "handoff", fromBotId: "bot-a", toBotId: "bot-b", text: "Next stage.", hop: 2 },
  {
    kind: "handoff",
    fromBotId: "bot-b",
    toBotId: "bot-a",
    text: "Finished the stage.",
    hop: 2,
    report: "completed",
  },
  { kind: "ask", text: "Remote or onsite?", status: "pending" },
  { kind: "ask", text: "Remote or onsite?", status: "answered", answer: "Remote" },
  {
    kind: "ask",
    text: "Send this reply?",
    status: "answered",
    answer: "allow",
    approvalEffectId: "approval-a",
  },
  { kind: "steps", steps: [{ label: "Searching candidates", count: 2 }], durationMs: 4200 },
  {
    kind: "bot_message_received",
    fromBotId: "bot-a",
    fromBotName: "Main",
    text: "Find ten people.",
    intent: "request",
    returnToMessageId: "message-a",
    hop: 1,
  },
  { kind: "meta", text: "Dana stopped the assistant" },
  { kind: "progress", text: "Thinking", phase: "thinking", summary: "Reading the role" },
  {
    kind: "ask",
    text: "Which experience counts?",
    status: "pending",
    actions: [
      { id: "choice-1", label: "Agent projects" },
      { id: "choice-2", label: "Coursework" },
    ],
  },
];

describe("stored event shapes", () => {
  it("match the reviewed schema of the current format version", () => {
    const payloads = Object.fromEntries(
      Object.entries(PRODUCT_EVENT_PAYLOAD_SCHEMAS)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([type, schema]) => [type, z.toJSONSchema(schema, { io: "input" })]),
    );
    const schema = JSON.stringify({
      blocks: z.toJSONSchema(MessageBlock, { io: "input" }),
      events: ProductEventType.options,
      payloads,
    });
    const hash = createHash("sha256").update(schema).digest("hex");
    expect(Math.max(...Object.keys(GOLDEN_BY_VERSION).map(Number))).toBe(EVENT_FORMAT_VERSION);
    expect(hash, "event format changed: bump EVENT_FORMAT_VERSION").toBe(
      GOLDEN_BY_VERSION[EVENT_FORMAT_VERSION],
    );
  });

  it("reads a saved button decision without a separate typed answer message", () => {
    const original = {
      effectId: "effect",
      messageId: "card",
      askIndex: 0,
      answeredByUserId: "recruiter",
      answer: "allow",
      requestHash: "a".repeat(64),
    };
    expect(EffectApprovalAnsweredPayloadSchema.parse(original)).toEqual(original);
  });

  it.each(OLD_ROWS)("still read a row written before the last change: %j", (row) => {
    expect(MessageBlock.safeParse(row).success).toBe(true);
  });
});
