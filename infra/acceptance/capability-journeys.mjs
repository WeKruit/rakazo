/* Journeys for what the agent can do for the recruiter itself (data for the one simulated customer). */

// 12-13 agent-capabilities audit: Kruit said it had no reminders while holding the schedule tools,
// described pages instead of opening them, and stopped at "the calendar connection was refused"
// instead of opening the card that connects it. Each journey starts from the account state where
// the recruiter met it. Kept beside simulated-journeys.mjs, which is at its size limit.
export function capabilityJourneys({ AGENCY_RECRUITER }) {
  const source = (what) => `12-13 user (agent-capabilities audit): ${what}`;
  return [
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
      name: "calendar-needed-new-account",
      mechanisms: ["state-claims"],
      gate: true,
      title: "新账号没连日历就想约面试",
      area: "scheduling",
      source: source("a role told the recruiter 「连接请求被拒绝」 and stopped instead of offering the connection"),
      chinese: true,
      maxTurns: 5,
      persona: `${AGENCY_RECRUITER} You signed up today, connected nothing, and want interviews to go on your Google Calendar.`,
      facts: () => "You will not finish a Google sign-in today: when a connection card appears, note it and stop there.",
      goals: [
        "Tell Kruit you want to book candidate interviews on your calendar: met only when Kruit puts the calendar connection in front of you (a card or button that starts it) and says what it will do once connected; telling you to find a settings page yourself, or that a request was refused, is not met.",
      ],
    },
  ];
}
