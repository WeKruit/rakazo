// Only these public, actor-owned fields cross the participant boundary. Native evidence stays local.
export function recruiterObservation({ persona, facts, goals, chats, cards, screen, moves }) {
  return {
    persona,
    facts,
    goals,
    conversations: chats.map(({ group, messages }) => ({
      name: group.name,
      messages: messages
        .filter((m) => m.text && (m.role === "user" || m.role === "bot"))
        .map(({ role, text }) => ({ role, text }))
        .slice(-8),
    })),
    openCards: cards.map(({ chat, text, options, send, approval, actions }, index) => ({
      index,
      chat,
      text,
      options,
      approval: Boolean(approval || send),
      buttons: (actions ?? []).map((action) => action.label),
    })),
    screen: { text: screen.text, buttons: screen.buttons, fields: screen.fields },
    previousMoves: moves.map(({ move, invalid }) => ({
      action: move.action,
      chat: move.chat,
      page: move.page,
      ...(move.action === "click" && invalid ? { clickProblem: invalid } : {}),
    })),
  };
}
export const recruiterActionRules = `Act as the hiring manager described below. Use only your own facts and this account's visible conversations, screen and controls. Choose your next action in your own words. Return one JSON object. To type, use {"action":"say","chat":"visible chat name","text":"your words"}. To inspect a page, use {"action":"look","page":"home|roles|inbox|results","chat":"visible chat name"}. To open a visible link or disclosure, use {"action":"click","text":"its visible label"}. To submit a card use {"action":"answer_card","card":0,"text":"answer"}. To approve or decline a displayed draft use {"action":"approve_send","card":0} or {"action":"deny_send","card":0}. To finish, use {"action":"done"}. The card number is the index in openCards.`;

// The emulated provider already registered/signed the actual callback. Hold that request,
// observe the scheduler's persisted input for that same email, then let the app receive it.
export async function observeSweepBeforePush({
  request,
  mailbox,
  readSweep,
  deliver,
  timeoutMs = 360_000,
  pollMs = 500,
}) {
  const payload = await request.clone().json();
  const matches = mailbox.filter(
    (m) =>
      m.ue_type === 2 &&
      m.campaign_id === payload.campaign_id &&
      m.lead === payload.lead_email &&
      m.eaccount === payload.email_account &&
      m.timestamp_created === payload.timestamp &&
      m.subject === payload.reply_subject,
  );
  if (payload.event_type !== "reply_received" || matches.length !== 1)
    throw new Error("No unique synthetic provider message matches its notification");
  const received = matches[0],
    since = Date.now(),
    end = since + timeoutMs;
  let input = await readSweep(received);
  while (!input) {
    if (Date.now() >= end)
      throw Error(
        "The scheduler did not persist an input for this original mail before its notification",
      );
    await new Promise((r) => setTimeout(r, pollMs));
    input = await readSweep(received);
  }
  const beforePush = Date.now(),
    response = await deliver(request);
  if (!response.ok) throw Error(`The native push endpoint returned ${response.status}`);
  return {
    response,
    proof: {
      mailId: received.id,
      thread: received.thread_id,
      heldAt: since,
      sweepInputAt: input.createdAt,
      pushReleasedAt: beforePush,
      pushReturnedAt: Date.now(),
      pushStatus: response.status,
    },
  };
}

export function mailSweepFixture(prisma, outbox) {
  const proofs = new Map();
  async function readSweep(received) {
    const row = await prisma.recruitingInboxMessage.findFirst({
      where: {
        direction: "received",
        email: { path: ["providerMessageId"], equals: received.id },
        role: { campaigns: { some: { campaignId: received.campaign_id } } },
      },
      select: { id: true, role: { select: { sourceThreadId: true } } },
    });
    if (!row?.role) return null;
    return prisma.sessionInput.findFirst({
      where: {
        session: { threadId: row.role.sourceThreadId },
        payload: { path: ["wakeKey"], equals: `inbound-mail:${row.id}` },
      },
      select: { createdAt: true },
    });
  }
  return {
    async push(request, deliver) {
      const { response, proof } = await observeSweepBeforePush({
        request,
        mailbox: outbox(),
        readSweep,
        deliver,
      });
      proofs.set(proof.mailId, proof);
      return response;
    },
    async original(received) {
      const end = Date.now() + 375_000;
      while (!proofs.has(received.id) && Date.now() < end)
        await new Promise((r) => setTimeout(r, 500));
      if (!proofs.has(received.id))
        throw new Error("No native sweep-before-push receipt for this candidate reply");
      return proofs.get(received.id);
    },
    receipts: () => [...proofs.values()],
  };
}

// This is a second observation by the signed-in recruiter after the actor has finished.
export async function reopenSubmittedMailProfile(ui, profile, mail, resumeUrl) {
  const { openCandidateMaterialProfile, readCandidateMaterialProfile } = await import(
    "./candidate-material-profile-browser.mjs"
  );
  const proof = {
    observer: "same signed-in recruiter after the last actor action",
    opened: false,
    read: false,
    at: new Date().toISOString(),
  };
  try {
    if (!profile.groupId || !profile.displayName)
      throw Error("No uniquely matched role and candidate to open");
    await ui.openPage("results", profile.groupId);
    await openCandidateMaterialProfile(ui.page, profile.displayName);
    proof.opened = true;
    const inbound = mail.filter((m) => m.ue_type === 2);
    if (inbound.length !== 1) throw Error("No single original incoming message");
    const fromOriginal = (m) =>
      m.providerMessageId === inbound[0].id && profile.candidateKeys.includes(m.candidateKey);
    const resume = profile.items.find(
      (m) =>
        fromOriginal(m) && m.category === "resume" && m.currentResume && m.source.url === resumeUrl,
    );
    const preferred = profile.items.find(
      (m) =>
        fromOriginal(m) &&
        m.category === "contact" &&
        m.preferredContact &&
        m.source.kind === "text" &&
        inbound[0].body.text.includes(m.source.text),
    );
    if (!resume || !preferred)
      throw Error("Original-submission résumé or preferred contact missing");
    proof.visible = await readCandidateMaterialProfile(ui.page, {
      resume: { url: resumeUrl },
      contact: { channel: preferred.channel, value: preferred.source.text },
    });
    proof.read = true;
  } catch (e) {
    proof.error = e.message;
  }
  proof.shot = await ui.shot("observer-candidate-profile");
  return proof;
}

// The independent recruiter read and the persisted archive must identify the same submission.
export function observedMailMaterial({
  original,
  candidateKey,
  expected,
  disposition,
  receipts,
  profile,
}) {
  if (
    disposition?.sourceId !== original.sourceId ||
    disposition?.providerMessageId !== original.providerMessageId ||
    disposition?.outcome !== "archived" ||
    disposition.materialReceiptIds.length !== 1 ||
    receipts.length !== 1 ||
    receipts[0].id !== disposition.materialReceiptIds[0]
  )
    throw Error("Missing the archived disposition and receipt for this original");
  const matches = (item) =>
    item &&
    item.candidateKey === candidateKey &&
    item.inboxId === original.inboxId &&
    item.sourceId === original.sourceId &&
    item.providerMessageId === original.providerMessageId &&
    item.category === expected.category &&
    (expected.category === "resume"
      ? item.source.kind === "url" && item.source.url === expected.value
      : item.preferredContact === true &&
        Boolean(item.channel?.trim()) &&
        item.source.kind === "text" &&
        item.source.text.includes(expected.value));
  const visible = profile.items.filter(matches);
  if (
    profile.status !== "available" ||
    visible.length !== 1 ||
    visible[0].materialReceiptId !== receipts[0].id ||
    !matches(receipts[0].result)
  )
    throw Error("Missing this candidate's original material on the reopened role profile");
  return visible[0];
}
