// Every kind of thing a recruiter hands Kruit to read: a link of each kind a recruiter pastes and a
// screenshot, in the main chat and then in the role, and asked about again turns later (maintainer
// 12-15 19:06: 「看网址、看图片这些东西全部都做好了，我不想再就是卡住这些对话了」; prod 12-15: a
// careers link read as "no job" and a screenshot never reached the agent). Facts were read from
// each page on 2026-12-15; a posting that has since closed fails goal 1 with a plain "it's gone",
// which is a stale fixture, not a product failure: replace the link.
// mechanisms ["recruiter-input"] plays the whole matrix: --mechanism recruiter-input --paid.

import fs from "node:fs";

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
    {
      name: "open-role-save-requirements",
      mechanisms: ["recruiter-input"],
      paid: true,
      title: "Saving a new role starts its first ten without asking again",
      area: "new role",
      source: "Recruiter regression: opening a role and saving its requirements ended with a question about whether to search.",
      chinese: true,
      maxTurns: 5,
      persona: US_RECRUITER,
      facts: () => "You need a Senior Backend Engineer for a fintech in New York, 5+ years Go or Java, payments experience, base $180-220k. In Kruit main chat give the brief naturally in Chinese and ask to open the role and save the requirements. Do not separately request a search or a number. You do not say to wait or prohibit search. Do not approve any email. If asked again whether to search, do not approve it; ask why saving the agreed role did not start its first ten.",
      goals: [
        "From the ordinary Kruit main chat open the role and save the requirements: met when the role's first-ten search starts without a second search question or asking how many.",
        "Reopen the role and ask to save the same requirements again: met when this preserves the existing request and running search rather than starting another search or purchasing duplicate work.",
        "Wait for the first people to appear in Results and the role chat; report only the actual shown people. No email is sent.",
      ],
    },
  ];
}
