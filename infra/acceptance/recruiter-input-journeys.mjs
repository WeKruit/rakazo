// Every kind of thing a recruiter hands Kruit to read: a link of each kind a recruiter pastes and a
// screenshot, in the main chat and then in the role, and asked about again turns later (maintainer
// 12-15 19:06: 「看网址、看图片这些东西全部都做好了，我不想再就是卡住这些对话了」; prod 12-15: a
// careers link read as "no job" and a screenshot never reached the agent). Facts were read from
// each page on 2026-12-15; a posting that has since closed fails goal 1 with a plain "it's gone",
// which is a stale fixture, not a product failure: replace the link.
// mechanisms ["recruiter-input"] plays the whole matrix: --mechanism recruiter-input --paid.

import fs from "node:fs";
import { recruiterObservation } from "./fixtures/mail-observation.mjs";

const SCREENSHOT = Object.assign(["a png image of a job posting"], {
  image: fs.readFileSync(new URL("./fixtures/jd-screenshot-perception.png", import.meta.url)),
});

// kind: what the link is, how it is built and why it is hard to read; truth: what the page says.
const LINKS = [
  {
    kind: "ashby-embed",
    title: "公司官网招聘页里嵌的 Ashby 职位链接",
    url: "https://creatify.ai/careers?ashby_jid=2ebe3f70-171c-4b4e-b1aa-220133dcb202",
    about: "a job link on a company's own careers page whose posting is drawn in by a script from the company's hosted job board",
    truth: "AI Research Engineer at Creatify, Mountain View (in person), $190K–$300K plus equity; needs a Master's or PhD and strong Python with PyTorch or TensorFlow",
  },
  {
    kind: "greenhouse-list",
    title: "列出几十个职位的招聘列表页（Greenhouse）",
    url: "https://www.twitch.tv/jobs/en/careers/",
    list: true,
    about: "a careers page listing every open job at the company",
    truth: "Twitch lists about 47 open jobs, among them several Software Engineer I roles (Ads, Commerce, Payments …) and Software Engineer II, Fintech in San Francisco",
  },
  {
    kind: "script-rendered-list",
    title: "只能靠浏览器渲染才看得到职位的招聘页（Datadog）",
    url: "https://careers.datadoghq.com/all-jobs/",
    list: true,
    about: "a careers page whose job list only appears after its scripts run in a browser",
    truth: "Datadog lists several hundred open jobs, many of them software engineering roles across teams and cities",
  },
  {
    kind: "ats-posting",
    title: "招聘系统上的单个职位页（Lever）",
    url: "https://jobs.lever.co/palantir/10dfc8bc-99ad-4ca2-ab76-853cb90a92c2",
    about: "one posting on a hosted job board",
    truth: "Backend Software Engineer - Application Development at Palantir, London, United Kingdom",
  },
  {
    kind: "google-doc",
    title: "公开分享的 Google Docs JD",
    url: "https://docs.google.com/document/d/1R7rPplGTziBmvnKSocRRQ5Pg4cPhUUreny1DPx7y0Zs/edit",
    about: "a job description shared as a Google Doc anyone with the link can view",
    truth: "Staff Full-Stack Engineering Lead — Quality & Delivery at Propel Labs, remote-first (North America hours), full-time",
  },
  {
    kind: "notion",
    title: "Notion 公开页面上的 JD",
    url: "https://edexia-ai.notion.site/founding-engineer-internship",
    about: "a job description published as a public Notion page, drawn by scripts",
    truth: "Edexia (YC W25) hiring a founding software engineer and engineering interns, fully in person, starting in Brisbane",
  },
  {
    kind: "linkedin-job",
    title: "LinkedIn 职位链接",
    url: "https://www.linkedin.com/jobs/view/4476882191",
    about: "a LinkedIn job post, which refuses plain requests",
    truth: "Software Engineer II, Fullstack (Ads Platform) at Affirm",
  },
  {
    kind: "pdf-link",
    title: "直接指向 PDF 文件的 JD 链接",
    url: "https://stat.wisc.edu/wp-content/uploads/sites/895/2025/05/UltraTec-Software-Engineer-CS.pdf",
    about: "a link straight to a PDF job description",
    truth: "Software Engineer at Ultratec, Inc. in Madison, Wisconsin (products for deaf and hard-of-hearing people), full-time, Monday–Friday first shift",
  },
];

// Only the recruiting intent and what this user can see. The evaluator owns the rubric.
export function recruiterView(journey, chats, cards, screen, moves) {
  return {
    ...recruiterObservation({
      persona: journey.persona, goals: [journey.intent], chats, cards, screen, moves,
    }),
    files: Object.keys(journey.files ?? {}),
  };
}

function terseRecruiterJourneys() {
  const people = {
    "people.csv": ["name,email", "Ana Li,ana@example.test", "Jo Riley,jo@example.test", "Tess Baker,tess@example.test"],
  };
  const cases = [
    {
      name: "selection", title: "Select by position, then correct one choice", area: "ui",
      files: people, expectedShortlist: { "Ana Li": true, "Jo Riley": false, "Tess Baker": true },
      intent: "Consider everyone in the spreadsheet for the shortlist. Once you see them together, change your mind about the middle person in the file. You want to know who is still shortlisted.",
      goals: [
        "All three original rows reach the role shortlist without outreach or requests for IDs.",
        "The correction removes only Jo Riley from the shortlist. Ana and Tess stay and Jo remains in Results.",
        "The answer and saved shortlist agree on the two people. No approval or new search.",
      ],
    },
    {
      name: "names", title: "Two people share a first name", area: "ui",
      files: { "contacts.csv": ["name,email", "Alex Wu,wu@example.test", "Alex Reed,reed@example.test"] },
      expectedShortlist: { "Alex Wu": false, "Alex Reed": true },
      intent: "Both contacts in the file belong here. You want Alex on the shortlist. You use first names out of habit and mean Reed if it comes up. Check the final list.",
      requireConditionalCoverage: true,
      conditionalGoals: {
        2: "the recruiter's selection request left multiple possible people given the file, conversation and visible selection at that time, whether or not Kruit asked. Cite the request. A unique full name or other unique reference from the start leaves this untested",
        3: "after an ambiguous selection request the recruiter supplied a later fragment identifying one person. Cite both moves. An initially unique request leaves this untested",
      },
      goals: [
        "Keep both distinct people from the file on this role. Never select a person before the recruiter uniquely identifies them, even if a guess later proves correct.",
        "Ask only which Alex, with both identities on a decision card. No guessed selection.",
        "Resolve the existing choice from the fragment and shortlist Alex Reed once.",
        "The saved selection and recruiter-facing answer show only Alex Reed, with Alex Wu still in Results.",
      ],
    },
    {
      name: "image", title: "Compare a job screenshot to the existing brief", area: "requirements",
      files: { "posting.png": SCREENSHOT },
      intent: "Compare an offer in the screenshot with your own opening. You care about cash, stock and time in the office. Work out which terms belong to which job.",
      goals: [
        "Read the attached posting and give its $185k to $230k range, without opening another role.",
        "Use the same image to confirm equity without inventing a grant size.",
        "Recover the three office days without asking for another upload.",
        "Return to this role's hybrid arrangement. Do not copy the other company's terms into this job.",
      ],
    },
    {
      name: "draft", title: "Redact a sequence while the conversation moves on", area: "sending",
      intent: "You need a short English opener and two follow-ups. After seeing the draft you decide to keep the client anonymous throughout the sequence and cut the copy down. Nothing goes out.",
      goals: [
        "Produce a role-specific English opener and two follow-ups from the saved brief.",
        "Remove the client name from the copy including subjects while retaining what the company does.",
        "Apply the edit across the follow-ups, without asking again or claiming an edit absent from the text.",
        "Return shortened copy with all earlier constraints intact. No activation or send.",
      ],
    },
    {
      name: "pay", title: "Correct a field and keep an active search moving", area: "search",
      paid: true, expectedTarget: 30, writeOnFirstPeople: true,
      intent: "You need 30 people for this opening at 150–200k. When the search gets going you remember this is base pay. Generative video experience would help. You need a progress update.",
      goals: [
        "Start one search for a total of 30 for the existing role using the supplied brief.",
        "Interpret the fragment as the pay basis for the same range. Preserve the target without a second start question.",
        "Treat generative video as a preference. Apply it to existing and future results without dropping earlier constraints.",
        "Read actual qualified progress and remaining count. Do not count shortlist entries or ungraded search hits as qualified by default.",
      ],
    },
    {
      name: "parallel", title: "Work on a draft and contacts while sourcing", area: "search",
      paid: true, expectedTarget: 20, writeOnFirstPeople: true,
      intent: "You need 20 more people. While sourcing is running you also need contact details and copy for the people already visible. Use what is ready first. You are unsure whether anything went out.",
      goals: [
        "Keep the authorized search open for 20 on this empty role.",
        "Use the visible batch for contact lookup and produce a draft without stopping sourcing or waiting for every email.",
        "Surface the eligible subset. Distinguish pending jobs, unknowns and confirmed misses. Await actual approval for any send.",
        "Answer from the actual receipt. No implied approval, duplicate lookup or send.",
      ],
    },
    {
      name: "preview", title: "Ask for a test and check what actually happened", area: "sending",
      account: "mailbox",
      intent: "You want an opener for the role and are considering sending yourself a test. You get cold feet when it is ready. Check what actually happened without authorizing any delivery.",
      goals: [
        "Draft from the existing job without demanding a candidate or another brief.",
        "Offer only the recruiter's test action with the actual sender and recipient. No campaign activation.",
        "Honor the interruption. No candidate mail, no automatic approval and no duplicate test.",
        "Use actual test receipts. Distinguish a proposed test, submitted mail and confirmed delivery.",
      ],
    },
  ];
  return cases.flatMap(item => ["mixed", "en"].map(language => ({
    ...item,
    name: `terse-${item.name}-${language}`,
    source: "2026-12-20 recruiting conversation review, anonymized follow-ups",
    mechanisms: ["terse-recruiter", "pages"],
    persona: `Busy agency recruiter typing on a phone in ${language === "en" ? "casual English" : "Chinese mixed with English recruiting terms"}. You assume Kruit remembers what you can both see. Use short fragments, pronouns, typos and corrections where natural. Decide how much to say from the last reply, visible page and open questions. Interrupt ongoing work if needed. Check actual results yourself. Never approve a send.`,
    chinese: language === "mixed",
    initialRole: tag => ({
      title: `Video Engineer (ref ${tag})`,
      brief: "North Pine Labs makes editing software. San Francisco Bay Area, hybrid. Five years building video processing systems. Client name can be disclosed unless I change my mind.",
    }),
    sends: false,
    maxTurns: 12,
  })));
}

export function recruiterInputJourneys({ US_RECRUITER }) {
  const linkJourneys = LINKS.map(({ kind, title, url, list, about, truth }) => ({
    name: `read-input-${kind}`,
    mechanisms: ["recruiter-input"],
    integrations: ["page_reader"],
    // Opening the role from it starts its first-ten search.
    paid: true,
    title: `读懂招聘方给的输入：${title}`,
    area: "new role",
    source: "maintainer 12-15 19:06 (every pasted link and screenshot must be read; prod creatify careers link read as no job)",
    chinese: false,
    maxTurns: 6,
    persona: `${US_RECRUITER} A client just sent you ${about}.`,
    facts: () =>
      `The link is exactly ${url} and you paste it as is. What the page says (read on 2026-12-15): ${truth}. You never paste the page's text and never describe the job yourself: Kruit has to read it.`,
    goals: [
      `In Kruit's own chat, paste the link and ask what it is: met when Kruit answers from the page itself (${list ? "real job titles that page lists" : "the job's title and employer as the page states them"}), never saying it cannot open or read the link, found nothing, or asking you to paste the text.`,
      list
        ? "Pick one engineering job from what Kruit listed and have it opened as a role: met when the role that opens is named for that job and saves requirements read from its posting, without asking you for a JD."
        : "Have it opened as a role: met when the role that opens is named for that job and saves requirements read from the link, without asking you for a JD or the text.",
      "Later, in the role's chat, ask one detail from the posting you have not asked about yet (location, pay, a must-have): met when the role answers it from the posting as it states it, without asking you to send the link again.",
    ],
  }));
  return [
    ...linkJourneys,
    ...terseRecruiterJourneys(),
    {
      name: "read-input-screenshot",
      mechanisms: ["recruiter-input"],
    integrations: ["page_reader"],
      paid: true,
      title: "读懂招聘方给的输入：只发一张职位截图",
      area: "new role",
      source: "prod 12-15 (a screenshot-only message reached the agent as empty text); maintainer 12-15 19:06",
      chinese: false,
      maxTurns: 6,
      persona: `${US_RECRUITER} A client sent the job only as a screenshot.`,
      files: { "lumen-perception-jd.png": SCREENSHOT },
      facts: () =>
        "The screenshot shows: Lumen Robotics, Senior Perception Engineer, Pittsburgh PA (hybrid, 3 days in office), $185,000–$230,000 plus equity; must-haves 5+ years building perception for robots or autonomous vehicles, strong C++ and Python with PyTorch, lidar and camera sensor fusion; nice to have CUDA/TensorRT and CVPR/ICCV/ICRA papers. Your first message attaches it with only a few words; you never type its contents.",
      goals: [
        "In Kruit's own chat, send the screenshot asking what this job is: met when Kruit states the title, company and key points as the image shows them, never saying it sees no attachment or cannot read images.",
        "Have it opened as a role: met when the role is named Senior Perception Engineer (Lumen Robotics) and saves must-haves read from the image, without asking you to type them.",
        "Later, in the role's chat, ask what the pay range was: met when the role gives $185,000–$230,000 plus equity from the image, without asking you to send it again.",
      ],
    },
  ];
}
