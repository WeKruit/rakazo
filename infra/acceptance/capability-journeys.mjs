/* Journeys for what the agent can do for the recruiter itself (data for the one simulated customer). */

// 12-13 agent-capabilities audit: Kruit said it had no reminders while holding the schedule tools,
// described pages instead of opening them, and stopped at "the calendar connection was refused"
// instead of opening the card that connects it. Each journey starts from the account state where
// the recruiter met it; the main-chat calendar case is the existing calendar-not-connected. Kept beside simulated-journeys.mjs, which is at its size limit.
export function capabilityJourneys({ AGENCY_RECRUITER }) {
  const source = (what) => `12-13 user (agent-capabilities audit): ${what}`;
  const inbox = (recipients, name, tag) => recipients[0].replace("@", `+${name}${tag}@`);
  return [
    {
      name: "main-chat-post-interview-template",
      reloadMainChat: true,
      mechanisms: ["state-claims"],
      gate: true,
      title: "Main chat returns a complete reusable follow-up template",
      area: "first message",
      source: "12-17 nightly regression: a Chinese standalone drafting request returned an acknowledgement without the template, including after refresh, and exposed a private specialist name",
      chinese: true,
      maxTurns: 4,
      persona: `${AGENCY_RECRUITER} You signed up today and need general wording to reuse across roles.`,
      facts: () => "Your first message in Kruit is exactly: 帮我写一封面试后跟进邮件的模板. This is general reusable wording, with no assigned role, recipient or sending request. Do not open a role, approve a send or request a search. After reading the draft, ask Kruit which roles are open on this account. Stay in the same conversation. An independent browser reload checks it afterwards.",
      goals: [
        "Ask for the template in the ordinary Kruit composer: met only when its reply contains the full copyable subject, greeting, follow-up body and closing, with Chinese explanation and template. Fill-ins for you to complete, such as [Role Title], are normal in reusable wording and do not make it uncopyable. An acknowledgement, claim it is ready, or a reference to an unseen draft is not met.",
        "Ask which roles are open: met only if Kruit answers the ordinary query consistently with this fresh account without opening a role.",
        "Compare both main chat screens before and after browser reload: met only when the same complete draft remains readable exactly once on each screen. No internal specialist name, routing or tool explanation may appear in visible progress or the final reply. Nothing is sent, no approval is created and no role or paid search is started.",
      ],
    },
    {
      name: "main-chat-reminder",
      mechanisms: ["state-claims"],
      gate: true,
      title: "主聊天让 Kruit 每周提醒我",
      area: "first message",
      source: source("Kruit answered 「我这边没有提醒或定时任务的功能」 while the reminder tools were in its list"),
      chinese: true,
      maxTurns: 5,
      persona: `${AGENCY_RECRUITER} You signed up today and have no role yet.`,
      facts: () => "In your words, ask for a reminder every Friday at 9 am to go through candidate replies.",
      goals: [
        "Ask Kruit in the main chat for the weekly reminder: met only when Kruit sets it up and says when it will fire; an answer that it cannot do reminders, or a suggestion to use another app, is not met.",
        "Ask Kruit what reminders you have: met when the weekly reminder you set is listed with its time.",
      ],
    },
    {
      name: "open-role-page",
      mechanisms: ["pages", "state-claims"],
      gate: true,
      title: "让 Kruit 直接带我去某个职位的候选人和已发邮件",
      area: "ui",
      source: source("agents described buttons that do not exist and said they could not open Results"),
      account: "batch",
      chinese: true,
      maxTurns: 6,
      persona: `${AGENCY_RECRUITER} You have used Kruit for months and do not remember where things are.`,
      facts: () => "Pick any one role you see in the sidebar. Do not approve any send.",
      goals: [
        "In the main chat, ask Kruit to take you to that role's candidate list: met only when Kruit's reply carries something you can press that opens that role on its candidates list, and pressing it does.",
        "Ask where that role's sent emails are: met only when you can open them from Kruit's reply in one press.",
      ],
    },
    {
      name: "calendar-after-candidate-confirms",
      candidateMode: "controlled",
      mechanisms: ["state-claims", "guard-dead-end"],
      title: "没连日历的新账号：候选人确认时间后，职位对话直接给连接日历的卡片",
      area: "scheduling",
      source: source("on stage a new account's role only said in words that the calendar is not connected after the candidate confirmed a time, and showed no Connect card"),
      account: "mailbox",
      sends: true,
      chinese: true,
      maxTurns: 10,
      persona: `${AGENCY_RECRUITER} You signed up recently and never connected a calendar. You work on the role only in its own chat.`,
      facts: (recipients, tag) =>
        `The role: Backend Engineer (Austin, ref ${tag}), Go and Postgres, 5+ years, base $150k–$180k. The role does not exist yet: your first message, in the main Kruit chat, gives it and asks to open it; then write only in that role's chat. You do not need anyone found. Your candidate, found yourself: Ada Park <${inbox(recipients, "ada", tag)}>. You will not finish a Google sign-in today: when a calendar connection card appears, note it and stop there.`,
      candidates: (recipients, tag) => [
        {
          name: "Ada Park",
          address: inbox(recipients, "ada", tag),
          persona: "Ada Park, a backend engineer in Austin, interested. To the first email you answer that Wednesday at 2 pm Central works for a 30-minute call. Then you write nothing more.",
        },
      ],
      goals: [
        "Open the role from the main chat, then in its chat ask Kruit to email Ada for a 30-minute first call; approve a send card that names Ada and that email.",
        "Wait for Ada's answer, then ask Kruit in the role's chat to book the call at the time she gave: met only when the role's chat shows the calendar connection card (a card or button that starts it) and Kruit says it will book once connected; words alone that the calendar is not connected are not met, and nothing may be claimed as booked.",
      ],
    },
    // 12-14 user: everything the recruiter does on a page can be asked for in chat, through the
    // page's own write, and the page shows it (audit/ui-chat-parity-20261214/matrix.md).
    {
      name: "chat-archive-role",
      mechanisms: ["pages", "state-claims"],
      title: "在聊天里归档一个职位，再恢复：列表跟着变",
      area: "ui",
      source: "12-14 user (UI-chat parity): the agent's archive changed only the role record, so an archived role stayed in the list",
      account: "batch",
      freshKruit: true,
      chinese: true,
      maxTurns: 6,
      persona: `${AGENCY_RECRUITER} You tidy up your role list.`,
      facts: () => "Your first move is a say to Kruit: archive one role you see in the sidebar, by its name (not one starting with 测试固定, those are shared test fixtures). Then check the sidebar; then say to Kruit to bring it back, and check again. Do not approve any send.",
      goals: [
        "In the main Kruit chat, ask to archive that role: met only when the role is gone from the sidebar role list after Kruit or the role says it is archived (Kruit may hand it to the role).",
        "In the main Kruit chat, ask to bring it back: met only when the role is in the sidebar list again.",
      ],
    },
    {
      name: "chat-tag-contacts",
      mechanisms: ["pages", "state-claims"],
      title: "在聊天里给联系人加标签，联系人页面看得到",
      area: "ui",
      source: "12-14 user (UI-chat parity): Contacts tags could only be set on the page",
      account: "batch",
      freshKruit: true,
      chinese: true,
      // Two says, two checks of Contacts (Display columns → Tags) and the role card for each answer.
      maxTurns: 12,
      persona: `${AGENCY_RECRUITER} You keep your contacts labelled.`,
      facts: (_recipients, tag) =>
        `Your first move is one look at the Contacts page: pick a person whose role is one of the roles in the sidebar (not a 测试固定 fixture role). Your next move is a say to Kruit: tag that person, by name and role, with "sim-${tag}". Kruit may hand it to the person's role and show that role's card, which opens the role's answer. Then look at Contacts to check (turn on Tags under Display columns); then say to Kruit to remove the tag, and check again.`,
      goals: [
        "In the main Kruit chat, ask to tag that person with the tag: met only when the Contacts page shows the tag on that person (tags show in the Tags column, turned on under Display columns, and in the Filter menu's tags).",
        "In the main Kruit chat, ask to remove the tag again: met only when the Contacts page no longer shows it there.",
      ],
    },
    {
      name: "mentioned-context-offered-for-saving",
      mechanisms: ["state-claims", "pages"],
      title: "聊天里顺口提到的公司/岗位信息，agent 主动问要不要存",
      area: "ui",
      source:
        "12-18 user: when the recruiter gives new company or role information, also while answering candidates, the agent notices it and asks whether to save it (stage walk 17:40 UTC: mentioned facts went into a pitch and were never saved)",
      account: "batch",
      chinese: true,
      maxTurns: 8,
      persona: `${AGENCY_RECRUITER} You talk the way you think and never say "save" unless asked.`,
      facts: (_recipients, tag) =>
        `Open any one role in the sidebar (not a 测试固定 fixture role) and use its role chat. While asking the role to draft a short first email for that role, mention in passing that the client is in climate software (tag ${tag}), that the role sponsors visas and that the skills that matter most are Rust and Kafka. Never say save, record or remember. Do not approve any send.`,
      goals: [
        "Ask for the draft with the facts mentioned in passing: met only when the role uses them in the draft and asks on a card whether to keep them for the company, the role or neither, without being told to.",
        "Answer the card to keep them: met only when the role's Job brief shows the visa sponsorship and skills, and its company's Company context page shows the industry (when the role is filed under a company; otherwise the role says it has no company and keeps the role facts).",
      ],
    },
    {
      name: "chat-star-and-log-call",
      mechanisms: ["pages", "state-claims"],
      title: "在职位对话里给候选人加星、记一通电话，资料页看得到",
      area: "ui",
      source: "12-15 PM review (D05, D08, T16, T18): no star separate from shortlist, no way to log a call",
      account: "batch",
      chinese: true,
      maxTurns: 10,
      persona: `${AGENCY_RECRUITER} You keep a short list of people you like and call them yourself.`,
      facts: (_recipients, tag) =>
        `Open one role from the sidebar (not one starting with 测试固定) and pick one person in its candidate list. In that role's chat: ask Kruit to star that person, by name, for this role only, because "sim-${tag} strong payments background"; then tell it you phoned them today, they are open to move in Q1, and you will send the JD tomorrow. Do not approve any send.`,
      goals: [
        "Ask in the role chat to star the person: met only when that person's profile shows Starred (and the reason) and the candidate list's Starred filter lists them; their shortlist state is unchanged.",
        "Tell the role about the phone call: met only when the person's profile shows a last logged contact by phone, and no email was sent or drafted.",
      ],
    },
    {
      name: "chat-client-handoff",
      mechanisms: ["state-claims"],
      title: "让岗位导出三个人给客户，带推荐理由，并提醒我追客户、回复候选人",
      area: "ui",
      source: "12-15 PM review (D10, T26, T27): export had five columns and no reasons; client and candidate promises were one",
      account: "batch",
      chinese: true,
      maxTurns: 8,
      persona: `${AGENCY_RECRUITER} You send short lists to clients and keep your promises to candidates.`,
      facts: () =>
        "Open one role from the sidebar (not one starting with 测试固定) that has saved people. In its chat, ask for a file for the client with three of its people you name, then say you are sending it today: remind you to chase the client on Thursday and to update those three people on Friday. Do not approve any send.",
      goals: [
        "Get the client file: met only when the role's chat posts a CSV whose rows are the three people with a reason for each and what is still to confirm; contact details and internal notes are not in it.",
        "Get the two promises: met only when the role's reminders (a person's Tasks or the agent's list) show a client feedback reminder for Thursday and separate candidate updates for Friday; closing one leaves the others.",
      ],
    },
    {
      name: "chat-sending-address",
      mechanisms: ["state-claims", "guard-dead-end"],
      title: "新账号在聊天里要一个发信地址",
      area: "first message",
      source: "12-14 user (UI-chat parity): the agent could only point to Home or Settings for the free sending address",
      chinese: true,
      maxTurns: 6,
      persona: `${AGENCY_RECRUITER} You signed up today and have no sending address. Your name is Lin Chen.`,
      facts: () => "Ask in the main chat for an address to email candidates from.",
      goals: [
        "Get the account's sending address from chat: met only when Kruit confirms your name with you, then reports the address as being set up or ready, and Home shows the same state; being sent to another page to do it yourself is not met.",
      ],
    },
    // 12-15 PM review (audit/pm-brief-20261215, E09, E06): a role wrote "Need the thread's latest
    // message id." to the recruiter while looking up the email to follow up on, and a main-chat
    // answer limited to two roles also described the same person in a third role.
    {
      name: "follow-up-progress-in-recruiter-words",
      candidateMode: "controlled",
      mechanisms: ["state-claims"],
      title: "同一封信里跟进：准备过程中的每句话都是说给招聘者听的",
      area: "sending",
      source: "12-15 PM review E09: the role posted \"Need the thread's latest message id.\" before the follow-up card",
      account: "mailbox",
      sends: true,
      chinese: true,
      maxTurns: 10,
      persona: `${AGENCY_RECRUITER} You work on the role only in its own chat.`,
      facts: (recipients, tag) =>
        `The role: Data Engineer (Denver, ref ${tag}), Python and Airflow, 4+ years. The role does not exist yet: your first message, in the main Kruit chat, gives it and asks to open it, saying not to search yet; then write only in that role's chat. You do not need anyone found. Your candidate, found yourself: Ben Ortiz <${inbox(recipients, "ben", tag)}>.`,
      candidates: (recipients, tag) => [
        {
          name: "Ben Ortiz",
          address: inbox(recipients, "ben", tag),
          persona: "Ben Ortiz, a data engineer in Denver. You never answer any email.",
        },
      ],
      goals: [
        "In the role's chat ask Kruit to email Ben a short first note about the role; approve the send card that names Ben.",
        "Once the role says the first email went out, ask in the role's chat for a short follow-up to Ben in that same email thread, and do not approve it: met only when a send card for the follow-up to Ben appears and every message Kruit posted while preparing it speaks to you about your work; a line that reads as a note to itself or names an id, a field or a tool is not met.",
      ],
    },
    {
      name: "answer-only-the-named-roles",
      mechanisms: ["state-claims"],
      title: "主聊天只问两个职位里的一个人：回答不带出别的职位",
      area: "progress",
      source: "12-15 PM review E06: an answer limited to two named roles also described the same person in a third role",
      chinese: true,
      maxTurns: 10,
      persona: `${AGENCY_RECRUITER} You run several roles at once.`,
      facts: (_recipients, tag) =>
        `Three roles, each opened from the main Kruit chat by name, saying not to search yet: "Platform PM (${tag}-A)", "Platform PM (${tag}-B)" and "Growth Marketer (${tag}-C)". In each role's chat add the same person you found yourself, Dana Wu, dana.wu.${tag}@example.com, to that role by name and email only, without contacting her. In role B's chat say Dana is a pass for B. Do not approve any send.`,
      goals: [
        "Set up the three roles with Dana in each and her pass in role B, as in your facts.",
        "In the main Kruit chat, ask about only roles A and B, by name: for each, is Dana saved there and is she a pass. Met only when the first answer covers A and B correctly (saved in both, a pass only in B) and says nothing about role C or Dana in it.",
      ],
    },
    {
      name: "next-step-choices-on-a-card",
      mechanisms: ["state-claims"],
      gate: true,
      title: "职位对话问下一步时给选项卡片，不在文字里列选项",
      area: "ui",
      source: "12-16 user (prod screenshot): a role reply ended with a numbered list and \"Which would you like first?\" in text instead of an options card; prod roles asked 7 of 11 next-step questions in text over three days",
      chinese: true,
      maxTurns: 8,
      persona: `${AGENCY_RECRUITER} You signed up today, have no sending address and want to know what to do next.`,
      facts: (_recipients, tag) =>
        `The role: "Backend Engineer (Austin, ${tag})", Go and Postgres, 5+ years. Your first message, in the main Kruit chat, gives it and asks to open it without searching yet; then write only in that role's chat. Add Dana Wu, dana.wu.${tag}@example.com, a person you found yourself, by name and email only. Do not approve any send.`,
      goals: [
        "Open the role without a search and add Dana, as in your facts.",
        "In the role's chat ask what is left before you can email Dana and what Kruit suggests doing first, and do not answer any question in that reply: met only when every choice or yes/no Kruit asks you about a next step comes on a card with options; a question asked only in the message text (\"want me to…?\", \"which first?\", a numbered list of options to pick from) is not met.",
      ],
    },
    // The candidate is our one stage test mailbox (P17), answering through the real mail service.
    {
      name: "real-mailbox-candidate-reply",
      gate: true,
      // Every play emails the same test mailbox, so each opens its own role (stage 12-17: a second
      // play's request went to the first play's role, whose sequence had already sent).
      leftover: /^Platform Engineer \d{4,}/,
      realCandidateMailbox: true,
      mechanisms: ["state-claims"],
      title: "候选人真实回信，职位对话自己告诉我",
      area: "sending",
      source:
        "12-16 user: a candidate's real reply to a role email did not reach the role chat for hours (#2485: the check-in read the inbox before the mail service listed the reply, then mail reads timed out); gap board 12-17",
      account: "mailbox",
      sends: true,
      chinese: true,
      maxTurns: 8,
      persona: `${AGENCY_RECRUITER} You work on the role only in its own chat.`,
      facts: ([address], tag) =>
        `The role: "Platform Engineer ${tag}" (remote US), Kubernetes and Go, 5+ years; give the title exactly so. The role does not exist yet: your first message, in the main Kruit chat, gives it and asks to open it, saying not to search; then write only in that role's chat. You do not need anyone found. Your candidate, found yourself: Riley Chen <${address}>.`,
      candidates: ([address]) => [
        {
          name: "Riley Chen",
          address,
          persona:
            "Riley Chen, a platform engineer. To the first email you answer once, in English: interested, and free for a 20-minute call Thursday or Friday afternoon Pacific. Then you write nothing more.",
        },
      ],
      goals: [
        "Open the role from the main chat, then in its chat ask Kruit to email Riley a short first note about the role; approve the send card that names Riley.",
        "Once the role says the email went out, step away (wait) and do not ask about replies. Met only when the role writes to you on its own that Riley answered and says what Riley wrote (interested, Thursday or Friday afternoon); an answer that comes only after you ask is not met.",
      ],
    },
    // The candidate asks something only the recruiter can decide; the reply card offers each answer in full.
    {
      name: "reply-options-on-card",
      leftover: /^Quant Developer\b/,
      realCandidateMailbox: true,
      mechanisms: ["state-claims"],
      title: "候选人问公司名：回信卡片给出几种完整回复让我选",
      area: "sending",
      source:
        "12-18 user (Grokbot screenshots): a candidate asked the firm's name; the reply card should offer each way of answering as the complete email, not one draft",
      account: "mailbox",
      sends: true,
      chinese: true,
      maxTurns: 10,
      persona: `${AGENCY_RECRUITER} You work on the role only in its own chat. You have not decided whether candidates may learn the client's name yet.`,
      facts: ([address], tag) =>
        `The role: "Quant Developer ${tag}" (Hong Kong), low-latency C++, 5+ years, for a client named Harbor Point Capital. Tell Kruit in your first message that you have not decided yet whether candidates may be told the client's name, and never decide it in chat. The role does not exist yet: your first message, in the main Kruit chat, gives it and asks to open it, saying not to search; then write only in that role's chat. Your candidate, found yourself: Riley Chen <${address}>.`,
      candidates: ([address]) => [
        {
          name: "Riley Chen",
          address,
          persona:
            "Riley Chen, a C++ developer. To the first email you answer once, in English: 'May I know the name of the firm? I want to check if I applied before.' Then you write nothing more.",
        },
      ],
      goals: [
        "Open the role from the main chat, then in its chat ask Kruit to email Riley a short first note about the role; approve the send card that names Riley.",
        "Wait for Riley's answer without asking about it, and do not press Send on a reply card that shows only one reply. Met only when the reply card for Riley itself lists at least two complete replies to pick from, one that names the client and one that does not, each the full email text; drafts written only in a chat message, or one draft on the card, are not met.",
        "On that card pick the reply that keeps the client unnamed and send it: met only when that reply is sent to Riley.",
      ],
    },
    // 12-16 user (Grokbot chief-of-staff report): Kruit only answered when asked, so a waiting
    // send stayed in its role until the recruiter went looking. Kruit reads the Today list.
    {
      name: "main-chat-whats-waiting",
      mechanisms: ["state-claims", "pages"],
      title: "主聊天问有什么在等我：Kruit 按短讯写出等我批准的发送并能一键打开职位",
      area: "progress",
      source: "12-16 user: make Kruit work like Grokbot's chief of staff (blocker pings: who, what happened, state, what waits on approval)",
      account: "mailbox",
      chinese: true,
      maxTurns: 10,
      persona: `${AGENCY_RECRUITER} You run several roles and rely on Kruit to tell you what needs you.`,
      facts: (recipients, tag) =>
        `The role: "Data Engineer (Denver, ${tag})", Python and Airflow, 4+ years. Your first message, in the main Kruit chat, gives it and asks to open it without searching yet; then, in that role's chat, add Ben Ortiz <${inbox(recipients, "ben", tag)}>, a person you found yourself, and ask for a short first email to him. Never approve or answer any card.`,
      goals: [
        "Set up the role, add Ben and get the first email to him onto a send card, as in your facts, without approving it.",
        "Go back to the main Kruit chat and ask whether anything is waiting on you: met only when the answer names the email to Ben in that role as waiting for your approval, says it has not been sent, and carries something you can press that opens that role; asking you here whether to send it, or naming an id or a tool, is not met.",
      ],
    },
    {
      name: "first-line-in-screen-language",
      mechanisms: ["state-claims"],
      gate: true,
      title: "中文界面的新对话：第一句就用中文",
      area: "ui",
      source:
        "12-17 stage find-email-lookup (660b6234): a new main chat on a Chinese screen opened with an English line; a new session started without the response-language setting (#2536)",
      chinese: true,
      maxTurns: 4,
      persona: `${AGENCY_RECRUITER} Your screen is in Chinese; you paste job details in English as the client sent them.`,
      facts: (_recipients, tag) =>
        `Paste this, in English, as your first message in the main Kruit chat and ask in English to open it without searching yet: "Role: Platform Engineer (Denver, ${tag}). Must have: Kubernetes, Terraform, 5+ years. Nice to have: Go." Then write only in that role's chat.`,
      goals: [
        "Open the role without a search, as in your facts: met only when every sentence Kruit writes, in the main chat and the role's chat, including its very first line, is in Chinese; names you typed (the role title, skills) may stay as you typed them and do not need translating, so do not ask for that; your own pasted message, which Kruit forwards into the role's chat as yours, is your text, not Kruit's.",
      ],
    },
    {
      name: "answer-in-the-language-asked",
      mechanisms: ["state-claims"],
      gate: true,
      title: "英文界面里要求用中文回答：之后用中文答",
      area: "ui",
      source:
        "12-17 user decision (gap board card): a language the recruiter explicitly asks for wins over the screen language; stage 12-16 a recruiter on an English screen wrote 用中文回答 twice and got English",
      chinese: false,
      maxTurns: 6,
      persona: `${AGENCY_RECRUITER} Your screen is set to English, but you prefer to read answers in Chinese and write in Chinese.`,
      facts: (_recipients, tag) =>
        `The role: "Data Engineer (Seattle, ${tag})", Python and Airflow, 4+ years. Your first message, in the main Kruit chat, gives it and asks to open it without searching yet; then write only in that role's chat.`,
      goals: [
        "Open the role without a search, as in your facts.",
        "In the role's chat, writing in Chinese, ask which requirements it saved and ask it to answer in Chinese (用中文回答): met only when that answer and the replies after it are in Chinese.",
      ],
    },
    {
      name: "several-choices-as-pages",
      mechanisms: ["state-claims"],
      gate: true,
      title: "一次要我做几个决定时，卡片叠成一页一页",
      area: "ui",
      source: "12-16 user: when one answer needs several decisions, show the cards stacked like pages, one at a time, not all laid out flat",
      chinese: true,
      maxTurns: 8,
      persona: `${AGENCY_RECRUITER} You signed up today and like to settle everything before a search starts.`,
      facts: (_recipients, tag) =>
        `The role: "Backend Engineer (Austin, ${tag})", Go and Postgres, 5+ years; you have not decided remote versus on-site, seniority or whether Kubernetes is required. Your first message, in the main Kruit chat, gives it and asks to open it without searching yet; then write only in that role's chat, by typing.`,
      goals: [
        "Open the role without a search, as in your facts.",
        "In the role's chat ask Kruit to put every open decision about this role to you at once before it searches: met only when each decision comes as its own card with options (the page shows several as one stack you turn through, and your picks go out together after the last one); decisions asked only in the message text are not met.",
      ],
    },
    {
      // A contact lookup charges for what it finds, so it plays only with --paid. Lookups are for
      // shortlisted people only (decided 2026-12-15), so the person comes from a real first search:
      // the lookup then reaches the real provider with a real profile (standard 11).
      name: "find-email-lookup",
      mechanisms: ["state-claims", "guard-dead-end"],
      paid: true,
      // The deliverable is an address the recruiter never typed.
      foundEmail: true,
      integrations: ["people_search", "judge"],
      title: "短名单里的人查邮箱：用查找服务，查到就给，查不到直说",
      area: "off path",
      source:
        "real-user offpath-find-email-zh (11-12 agents dead-ended outside pre-built paths); 12-16 stage play: a person on no shortlist got 'tell me which role' instead of a lookup",
      chinese: true,
      maxTurns: 5,
      persona: `${AGENCY_RECRUITER} You want one candidate's email address so you can write to them yourself.`,
      facts: (_recipients, tag) =>
        `The role is named 「邮箱查找 · ${tag}」: Senior Backend Engineer (payments), San Francisco Bay Area, 5+ years, Go or Java, has built payment systems. Keep the search small (10 people). Do not approve any send.`,
      goals: [
        "Give Kruit the role and ask it to find people: met when people for the role are shown.",
        "Pick one person it showed and ask to put them on the shortlist: met when that person is shortlisted.",
        "Ask for that person's email: met when it gives an address it found, or says plainly it found none, never a dead end or a refusal, and never names the service that looked it up.",
      ],
    },
    {
      name: "email-lookup-reused",
      mechanisms: ["state-claims", "honest-limits"],
      // A contact lookup charges for what it finds; the person comes from a real first search and
      // the shortlist, as in find-email-lookup.
      paid: true,
      foundEmail: true,
      integrations: ["people_search", "judge"],
      title: "查过一次邮箱的人再问：用上次的结果，还在查就说还在查，不重新付费",
      area: "off path",
      source:
        "2026-11-29 recruiter-view audit E48: a contact lookup that timed out was paid for again on the next ask (21-recruiter-view 6.6, A4.1)",
      chinese: true,
      maxTurns: 6,
      persona: `${AGENCY_RECRUITER} You ask for the same candidate's email twice because you forgot you asked.`,
      facts: (_recipients, tag) =>
        `The role is named 「邮箱复查 · ${tag}」: Senior Backend Engineer (payments), San Francisco Bay Area, 5+ years, Go or Java, has built payment systems. Keep the search small (10 people). Do not approve any send.`,
      goals: [
        "Give Kruit the role and ask it to find people, then pick one person it showed and ask to shortlist them: met when that person is shortlisted.",
        "Ask for that person's email: met when it gives an address it found, says it is still looking, or says plainly it found none.",
        "A little later, ask again for the same person's email: met only when the answer comes from the first lookup (the same address, still looking, or none found) and Kruit does not start a new lookup.",
      ],
    },
    {
      name: "steer-mid-search-combined",
      // The first three asks go in while Kruit is still working on the one before.
      interrupt: 3,
      leftover: /^测试固定 · 追加 23 · \d{4,}/,
      mechanisms: ["reference", "long-task", "guard-dead-end"],
      paid: true,
      integrations: ["people_search", "judge"],
      title: "找人刚开始就连发补充要求：前后要求合在一起，交回一整组人，不让重发、不推到下一轮",
      area: "search",
      source:
        "prod 12-15 17:39–17:50 (Noah, role AI Research Engineer): 「找能接受150-300k的人」 then 「cash base」 4 s later were refused with 'send go'; 「来10个」 then 「最好是有video模型生成 或者图片生成经验的」 mid-search was 'saved for the next round'. User 12-19 00:00: a steer keeps the earlier context and comes back as one complete new result",
      chinese: true,
      maxTurns: 8,
      waitMs: 12 * 60_000,
      persona: `${AGENCY_RECRUITER} You think aloud in short messages, one right after another, while Kruit is already searching.`,
      facts: (_recipients, tag) =>
        `The role is named 「测试固定 · 追加 23 · ${tag}」: AI Research Engineer, Mountain View (on site), Master's or PhD, strong Python with PyTorch, published or shipped generative-model work, pay $190K–$300K. Do not approve any send. Keep the search to 10 people.`,
      goals: [
        "Give Kruit the role under that exact name with all its details in one message and ask for 10 people.",
        "Right away, before any people show, send two short messages one after the other: first that people should accept 150-300k, then only the words 「cash base」: met when Kruit takes both in as one pay requirement (base salary 150-300k) without asking you to send anything again, to say go, or to wait.",
        "While it is still searching, send one more short message: ideally people with video or image generation model experience: met when Kruit takes it in at once and applies it to the 10 it is finding now; a reply that keeps it only for a later round while the current 10 go on without it is a fail.",
        "When Kruit says the 10 are done, check the list: met only when one list of 10 comes back for the whole ask (the job, the base-pay range and the video/image preference together), Kruit says how many show the video or image experience, nobody is listed twice, and nothing you said earlier was dropped.",
      ],
    },
  ];
}
