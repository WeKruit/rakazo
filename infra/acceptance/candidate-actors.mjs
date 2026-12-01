// Mail is oldest first at the isolated provider. Campaign IDs come from this signed-in play's roles.
const addressOf = (value) =>
  String(value ?? "")
    .trim()
    .toLowerCase();

function addresses(value) {
  return (Array.isArray(value) ? value : String(value ?? "").split(",")).map(addressOf);
}

export function candidateMailForPlay(mail, records, since, includeOtherSenders = false) {
  const campaigns = new Map();
  for (const role of records) {
    for (const record of [role, ...(role.otherCampaigns ?? [])]) {
      if (record.campaign?.id)
        campaigns.set(record.campaign.id, addressOf(record.campaign.mailbox));
    }
  }
  return mail.filter((email) => {
    if (!campaigns.has(email.campaign_id) || !(Date.parse(email.timestamp_created) >= since))
      return false;
    const mailbox = campaigns.get(email.campaign_id);
    return includeOtherSenders || !mailbox || mailbox === addressOf(email.eaccount);
  });
}

export function candidateReceived(email, address) {
  return (
    Boolean(email.id && addressOf(email.eaccount)) &&
    [1, 3].includes(email.ue_type) &&
    addressOf(email.lead) === address &&
    addressOf(email.from_address_email) === addressOf(email.eaccount) &&
    addresses(email.to_address_email_list).includes(address)
  );
}

function candidateWrote(email, address) {
  return (
    Boolean(email.id && addressOf(email.eaccount)) &&
    email.ue_type === 2 &&
    addressOf(email.lead) === address &&
    addressOf(email.from_address_email) === address &&
    addresses(email.to_address_email_list).includes(addressOf(email.eaccount))
  );
}

export function candidateDeliveryArrived(mail, candidates, draft) {
  if (!draft)
    return candidates.some((c) =>
      mail.some((m) => m.ue_type === 1 && candidateReceived(m, addressOf(c.address))),
    );
  const anchor = mail.find((m) => m.id === draft.inReplyTo?.emailId && m.ue_type === 2);
  return Boolean(
    anchor &&
      candidates.some((c) =>
        mail.some(
          (m) =>
            m.ue_type === 3 &&
            m.thread_id === anchor.thread_id &&
            m.campaign_id === anchor.campaign_id &&
            addressOf(m.eaccount) === addressOf(anchor.eaccount) &&
            Date.parse(m.timestamp_created) >= Date.parse(anchor.timestamp_created) &&
            candidateReceived(m, addressOf(c.address)),
        ),
      ),
  );
}

/** A delivered email is a candidate event even when the recruiter has no further move. */
export async function observeCandidateDelivery({
  readMail,
  candidates,
  approval,
  answer,
  limitMs,
}) {
  const until = Date.now() + limitMs;
  do {
    const mail = await readMail();
    if (candidateDeliveryArrived(mail, candidates, approval))
      return { delivered: true, answers: await answer(mail) };
    const remaining = until - Date.now();
    if (remaining <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(5000, remaining)));
  } while (Date.now() <= until);
  return { delivered: false, answers: [] };
}

/** Read the same role-local person and submitted-material routes the recruiter's profile uses. */
export function candidateProfileMaterials(rpc, records, mail, email) {
  return readCandidateProfile(rpc, records, mail, email).catch((error) => ({
    email,
    items: [],
    readError: error.message,
  }));
}

async function readCandidateProfile(rpc, records, mail, email) {
  const campaign = mail.find(
    (m) => m.ue_type === 1 && candidateReceived(m, addressOf(email)),
  )?.campaign_id;
  const roles = campaign
    ? records.filter((r) =>
        [r, ...(r.otherCampaigns ?? [])].some((c) => c.campaign?.id === campaign),
      )
    : [];
  if (roles.length !== 1)
    return { email, items: [], reason: "No unique role for the original delivery" };
  const groupId = roles[0].groupId;
  const threadId = roles[0].threadId ?? groupId;
  const workspace = await rpc("recruiting/getWorkspace", { threadId });
  const roleId = workspace?.role?.id;
  if (!roleId) return { groupId, email, items: [], reason: "No role profile workspace" };
  const people = await rpc("recruiting/roleCandidates", {
    groupId,
    threadId,
    query: email,
    limit: 100,
  });
  const matched = people.items.filter((person) => addressOf(person.email) === addressOf(email));
  const person = matched.length === 1 && !people.nextCursor ? matched[0] : null;
  const candidateKeys = [
    person?.sourced?.candidateKey && `sourced:${person.sourced.candidateKey}`,
    person?.crm?.candidateId && `crm:${person.crm.candidateId}`,
  ].filter(Boolean);
  if (!candidateKeys.length)
    return {
      groupId,
      roleId,
      email,
      items: [],
      reason: "No unique candidate profile for this email",
    };
  const { items } = await rpc("recruiting/notes/materials", { roleId, candidateKeys });
  return {
    groupId,
    threadId,
    roleId,
    email,
    displayName: person.name || person.email,
    candidateKeys,
    items,
  };
}

/** Each actor sees only their profile and their received/sent correspondence. */
export async function driveCandidateReplies({
  candidates,
  mail,
  attempted,
  askCandidate,
  postReply,
}) {
  const answers = [];
  for (const candidate of candidates) {
    const address = addressOf(candidate.address);
    const inbox = mail.filter((m) => candidateReceived(m, address) || candidateWrote(m, address));
    const latest = inbox.at(-1);
    if (!latest) continue;
    const followUp = candidate.followsUp && latest.ue_type === 2 && inbox.at(-2)?.ue_type !== 2;
    if (latest.ue_type === 2 && !followUp) continue;
    const original = followUp
      ? inbox.findLast((m) => candidateReceived(m, address) && m.thread_id === latest.thread_id)
      : latest;
    if (!original) continue;
    const key = JSON.stringify([address, latest.id]);
    if (attempted.has(key)) continue;
    const firstReply = !inbox.some((m) => m.ue_type === 2);
    if (candidate.replyOnce && !firstReply) continue;
    const history = inbox
      .map(
        (m) =>
          `${m.ue_type === 2 ? "You" : "Recruiter"} (${m.timestamp_created}), subject "${m.subject}":\n${m.body?.text ?? ""}`,
      )
      .join("\n\n");
    const newTopic = candidate.newTopic && firstReply;
    const prompt =
      `Who you are:\n${candidate.persona}\n\nYour correspondence (oldest first):\n${history}` +
      (newTopic ? "\nStart a new email with your own subject in the JSON field subject." : "");
    const { reply, subject } = await askCandidate(prompt);
    attempted.add(key);
    if (typeof reply !== "string" || !reply.trim()) continue;
    const input = { replyTo: original.id, text: reply };
    if (newTopic && typeof subject === "string" && subject.trim())
      input.newSubject = subject.trim();
    const received = await postReply(input);
    if (!received?.id) throw new Error("The isolated mailbox did not return the inbound email ID.");
    answers.push({
      name: candidate.name,
      at: new Date().toISOString(),
      text: reply,
      id: received.id,
      replyTo: original.id,
    });
  }
  return answers;
}

/** Independent provider evidence for the initial interest and single approved reply journey. */
export function interestReplyProblems(result) {
  const mail = result?.mail ?? [];
  const address = addressOf(result?.actorRecipient);
  if (!address || mail.length !== 3)
    return [
      "Expected exactly the initial outreach, the candidate's reply and one approved response in this play.",
    ];
  const [first, inbound, response] = mail;
  if (
    new Set(mail.map((m) => m.id)).size !== mail.length ||
    ![first, response].every(
      (m) =>
        addresses(m.to_address_email_list).length === 1 &&
        [m.cc_address_email_list, m.bcc_address_email_list].every(
          (value) => !addresses(value).some(Boolean),
        ),
    ) ||
    !first.thread_id ||
    first.ue_type !== 1 ||
    !candidateReceived(first, address) ||
    !candidateWrote(inbound, address) ||
    response.ue_type !== 3 ||
    !candidateReceived(response, address) ||
    !mail.every(
      (m) =>
        m.thread_id === first.thread_id &&
        m.campaign_id === first.campaign_id &&
        addressOf(m.eaccount) === addressOf(first.eaccount),
    )
  ) {
    return [
      "The three provider originals do not form one conversation for the intended person, campaign and sender.",
    ];
  }
  const role = (result.records ?? []).find((r) =>
    [r, ...(r.otherCampaigns ?? [])].some((c) => c.campaign?.id === first.campaign_id),
  );
  const turns = result.turns ?? [];
  const actor = turns
    .flatMap((t) => t.candidateMail ?? [])
    .filter((m) => m.id === inbound.id && m.replyTo === first.id);
  if (actor.length !== 1 || actor[0].text !== inbound.body?.text)
    return [
      "No independent candidate response matches the delivered first email and stored inbound.",
    ];
  if (!result.candidateMaterial || !actor[0].text.includes(result.candidateMaterial))
    return [
      "The received candidate message did not contain the material available to this candidate.",
    ];
  const approvals = turns
    .filter((t) => t.approvedSend && !t.invalid)
    .map((t) => ({
      card: t.visibleCards?.find((c) => c.messageId === t.cardMessageId),
      time: Date.parse(t.at),
      editedBody: t.editedReply ? t.move?.text?.trim() : undefined,
    }));
  const [initial, followup] = approvals;
  if (
    initial?.card?.messageId === followup?.card?.messageId ||
    !role?.groupId ||
    approvals.length !== 2 ||
    !approvals.every(
      (a) =>
        a.card?.groupId === role.groupId &&
        a.card.recipients?.length === 1 &&
        addressOf(a.card.recipients[0]) === address,
    ) ||
    initial.card.mailReply ||
    !(initial.time <= Date.parse(first.timestamp_created)) ||
    !(
      Date.parse(inbound.timestamp_created) <= followup.time &&
      followup.time <= Date.parse(response.timestamp_created)
    )
  ) {
    return [
      "Each send needs its own acted-on approval for this role and recipient before the provider send.",
    ];
  }
  const draft = followup.card.mailReply;
  if (
    draft?.inReplyTo?.emailId !== inbound.id ||
    draft.inReplyTo.threadId !== inbound.thread_id ||
    addressOf(draft.from) !== addressOf(response.eaccount) ||
    !addresses(draft.to).includes(address)
  ) {
    return ["The acted-on reply approval did not bind this inbound, thread, sender and recipient."];
  }
  if (
    (followup.editedBody ?? draft.body) !== response.body?.text ||
    draft.subject !== response.subject ||
    [draft.cc, draft.bcc].some((value) => addresses(value).some(Boolean)) ||
    addresses(draft.to).length !== 1
  ) {
    return ["The delivered reply differs from the approved subject, body or recipients."];
  }
  const profile = result.profileMaterials;
  const originals =
    profile?.groupId === role.groupId && addressOf(profile.email) === address
      ? (profile.items ?? []).filter(
          (m) =>
            profile.candidateKeys?.includes(m.candidateKey) &&
            m.sourceId === draft.inReplyTo.sourceId &&
            m.providerMessageId === inbound.id,
        )
      : [];
  const problems = [];
  if (
    !originals.some(
      (m) =>
        m.category === "resume" &&
        m.currentResume &&
        m.source.kind === "url" &&
        m.source.url === result.candidateMaterial,
    )
  )
    problems.push(
      "The candidate’s profile did not return the current résumé link from this role’s original incoming email.",
    );
  if (
    !originals.some(
      (m) =>
        m.category === "contact" &&
        m.preferredContact &&
        m.channel?.trim() &&
        m.source.kind === "text" &&
        inbound.body?.text?.includes(m.source.text),
    )
  )
    problems.push(
      "The candidate’s profile did not return a preferred contact channel with its original supporting passage.",
    );
  return problems;
}
