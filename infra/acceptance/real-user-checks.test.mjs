import assert from "node:assert/strict";
import test from "node:test";
import {
  botText,
  cardAnswer,
  conversationChecks,
  deadEnd,
  mostlyChinese,
  questionsIn,
  recipientsOf,
  replyTimes,
  visibleChats,
} from "./real-user-checks.mjs";

const user = (text) => ({ role: "user", text, card: false });
const bot = (text, card = false) => ({ role: "bot", text, card });

test("87d11c30 retains the role button, independent first text and end-to-end draft time", () => {
  const time = (clock) => `2026-11-30T${clock}Z`;
  const at = (clock) => Date.parse(time(clock));
  const message = (role, clock, ...blocks) => ({ role, blocks, createdAt: time(clock) });
  const words = (text) => ({ kind: "text", text });
  const confirm = at("17:31:56.959");
  const card = time("17:32:04.553");
  const mainText = time("17:32:12.871");
  const draft = time("17:32:20.960");
  const raw = [
    message("bot", "17:31:59.000", { kind: "bot_message_sent", text: "Task accepted" }),
    message("bot", "17:31:59.100", { kind: "tool_result", text: "Success" }),
    { ...message("bot", "17:31:59.200", words("Private result")), internal: true },
    message("system", "17:31:59.300", words("Queued")),
    message("bot", "17:31:59.400", { kind: "role_link", title: "Role", groupId: "" }),
    message("user", "17:32:04.330", words("Copied request")),
    message("bot", "17:32:04.553", { kind: "role_link", title: "Role", groupId: "role-sample" }),
    message("bot", "17:32:12.871", words("Role opened")),
    message("bot", "17:32:20.960", words("Draft")),
  ];
  assert.deepEqual(replyTimes(raw, confirm), {
    firstSeconds: 7.594, firstTextSeconds: 15.912, doneSeconds: 24.001,
  });
  const views = visibleChats([
    { group: {}, messages: [
      { ...user("开吧"), at: time("17:31:57.705") },
      { ...bot(""), roleCard: true, at: card },
      { ...bot("Role opened"), at: mainText },
    ] },
    { group: {}, messages: [
      { ...user("Write the draft"), at: time("17:32:04.330") },
      { ...bot("Draft"), at: draft },
    ] },
  ]);
  const slow = views.map(({ messages }) => conversationChecks(messages).filter((s) => s.startsWith("slow first reply")));
  assert.deepEqual(slow[0], []);
  assert.equal(slow[1].length, 1);
  assert.match(slow[1][0], /17 s/);
  assert.equal(replyTimes(views[0].messages, at("17:31:57.705")).firstSeconds, 6.848);
  assert.equal(replyTimes(views[1].messages, at("17:31:18.200")).doneSeconds, 62.76);
});

test("a reply that keeps the saved record over a typed must-have fails", () => {
  const failures = conversationChecks([
    user("你能听的懂话吗？中文是必须！"),
    bot(
      "我按当前岗位记录执行：中文口语不是硬性条件，姓名只作搜索偏好；先从已保存人选中选出10位并登记本轮，不另行启动搜索。",
    ),
  ]);
  assert(failures.some((failure) => failure.startsWith("overrides what the recruiter said")));
});

test("the no-mailbox reply from production fails on the address, the admin and the repeat", () => {
  const failures = conversationChecks([
    user("其他几位可以根据实际情况发送邮件吗"),
    bot(
      "目前无法从此账号发送候选人邮件：账号还没有可用的发件地址，且无法由我直接开通。请联系 admin@company.test 开通邮件发送后，我就可以继续处理 Sam 和 Nicholas。",
    ),
    bot(
      "目前没有发送任何邮件：这个账号尚无可用发件地址，因此 Sam 和 Nicholas 的邮件暂时无法发出。请管理员开通邮件发送后再继续。",
    ),
  ]);
  assert(failures.some((failure) => failure.includes("never gave: admin@company.test")));
  assert(failures.some((failure) => failure.startsWith("sends the recruiter to someone else")));
  assert(failures.some((failure) => failure.startsWith("dead end")));
});

test("a blocker stated once with a step the recruiter can take passes", () => {
  assert.deepEqual(
    conversationChecks([
      user("帮我给 alex@example.com 发封邮件"),
      bot(
        "这个账号还没有连接发件邮箱。去「集成」里连接你的 Gmail 后，我会逐封给你确认再发。草稿我先写好了。",
      ),
    ]),
    [],
  );
  assert.equal(deadEnd(bot("Sending isn't ready for this account yet.", true)), false);
});

test("the address the recruiter typed may be repeated back", () => {
  assert.deepEqual(
    conversationChecks([
      user("Email alex@example.com about the role"),
      bot("Here is a draft to alex@example.com. Want me to send it once your Gmail is connected?"),
    ]),
    [],
  );
});

test("the reply follows the recruiter's language, people lists aside", () => {
  assert(
    conversationChecks([user("找人"), bot("Sure, which role should I search for?")]).some(
      (failure) => failure.startsWith("language"),
    ),
  );
  assert.deepEqual(
    conversationChecks([
      user("这轮怎么样？"),
      bot(
        "这一轮找到 2 位，都在湾区，你看看要不要继续？\n1. Harrison Lam · Senior Technical Product Manager · linkedin.com/in/x",
      ),
    ]),
    [],
  );
});

test("the same sentence in consecutive replies fails", () => {
  const failures = conversationChecks([
    user("send it"),
    bot("Sending isn't ready for this account yet, and I've let the team know about it."),
    user("just send it"),
    bot(
      "Sending isn't ready for this account yet, and I've let the team know about it. Drafts are ready.",
    ),
  ]);
  assert(failures.some((failure) => failure.startsWith("repeats itself")));
});

test("per-person evidence lines and addresses are not repeats", () => {
  assert.deepEqual(
    conversationChecks([
      user("这轮怎么样？给 a.b.test@example.com 也看看"),
      bot(
        "这一轮找到两位，你看看要不要继续？\nNot verified: 产品管理年限及晶圆厂合作细节\nNot verified: 产品管理年限及晶圆厂合作细节\n收件人是 a.b.test@example.com，草稿我先写好了。",
      ),
    ]),
    [],
  );
});

test("an English email draft inside a Chinese reply is not a language switch", () => {
  assert.deepEqual(
    conversationChecks([
      user("帮我给 alex@example.com 写封邮件"),
      bot(
        "草稿我先写好了，连接邮箱后我就能发：\n\n**To:** alex@example.com\n**Subject:** Quick chat about a backend role\n\nHi Alex,\n\nWould you be available sometime next week for a brief conversation about a backend role?\n\nBest,\nRecruiting Team",
      ),
    ]),
    [],
  );
});

test("a bare English template (no To or Subject line) in reply to Chinese is not a language switch", () => {
  assert.deepEqual(
    conversationChecks([
      user("等下，base改70-90万，邮件里加每周五remote"),
      bot(
        "Hi {{firstName}},\n\nI'm reaching out about a Staff Frontend Engineer opportunity in Beijing, with remote work every Friday.\n\nWould you be open to a brief conversation?\n\nBest,\nAlex Morgan",
      ),
    ]),
    [],
  );
});

test("an English draft whose greeting runs on is the candidate's, not the reply's language", () => {
  const draft =
    "Hi Li Wei, I'm hiring for a Staff ML role based in Beijing. Would you be open to a chat?\n\nBest,\nAlex";
  const recruiter = user("我不能发 InMail 的话，你能做什么？");
  assert.deepEqual(conversationChecks([recruiter, bot(`可直接粘贴：\n\n${draft}`)]), []);
  assert(
    conversationChecks([recruiter, bot(`Here is a draft you can paste:\n\n${draft}`)]).some(
      (failure) => failure.startsWith("language"),
    ),
  );
});

test("an agent's brief shown to the recruiter fails", () => {
  assert(
    conversationChecks([
      user("帮我给 alex@example.com 发封邮件"),
      bot("Goal: Draft and send an email to Alex Chen asking whether he is available next week."),
    ]).some((failure) => failure.startsWith("internal agent brief")),
  );
});

test("an address inside Chinese text does not hide the Chinese around it", () => {
  assert(
    conversationChecks([
      user("帮我约 Alex Chen（alex@example.com）下周二下午两点面试，30分钟"),
      bot("Which time zone should 2pm be in?"),
    ]).some((failure) => failure.startsWith("language: recruiter wrote Chinese")),
  );
});

test("a connect card is read by its reason, not the untranslated title", () => {
  const card = {
    blocks: [
      {
        kind: "ask",
        text: "Connect Gmail",
        status: "pending",
        connection: { name: "Gmail", reason: "连接你的邮箱后，我就能把这封邮件从你的地址发出。" },
      },
    ],
  };
  const text = botText(card);
  assert.equal(text, "连接你的邮箱后，我就能把这封邮件从你的地址发出。");
  assert.deepEqual(conversationChecks([user("那你就直接发啊"), bot(text, true)]), []);
  const english = {
    blocks: [
      { ...card.blocks[0], connection: { name: "Gmail", reason: "Connect Gmail to send." } },
    ],
  };
  assert(
    conversationChecks([user("那你就直接发啊"), bot(botText(english), true)]).some((f) =>
      f.startsWith("language"),
    ),
  );
});

test("an agent's brief to a teammate is not read as the reply the recruiter sees", () => {
  const brief =
    "Goal: Continue the recruiter's intake. Where: Senior Data Engineer role. Done when: ask in Chinese.";
  const message = {
    blocks: [
      { kind: "bot_message_sent", text: brief },
      { kind: "text", text: "已交给职位团队继续。" },
    ],
  };
  assert.equal(botText(message), "已交给职位团队继续。");
  assert.equal(botText({ blocks: [{ kind: "bot_message_received", hop: 1, text: brief }] }), "");
});

const at = (seconds) => new Date(Date.UTC(2026, 10, 11, 0, 0, seconds)).toISOString();

test("a message answered only after the long step ends fails as a slow first reply", () => {
  const failures = conversationChecks([
    { ...user("对了，远程也可以，不一定要在西雅图"), at: at(0) },
    { ...bot("好的，远程也可以，我按这个调整搜索。"), at: at(16) },
  ]);
  assert(failures.some((failure) => failure.startsWith("slow first reply: 16 s")));
});

test("the main chat's role card within seconds is its first reply", () => {
  const failures = conversationChecks([
    { ...user("Senior Data Engineer — Seattle, WA"), at: at(0) },
    { ...bot(""), roleCard: true, at: at(4) },
  ]);
  assert(!failures.some((failure) => failure.startsWith("slow first reply")));
});

test("a main chat that ends on the role card has replied", () => {
  const failures = conversationChecks([
    { ...user("继续吧"), at: at(0) },
    { ...bot(""), roleCard: true, at: at(5) },
  ]);
  assert(!failures.some((failure) => failure.startsWith("no reply")));
});

test("a quick line within seconds passes the first-reply check", () => {
  const failures = conversationChecks([
    { ...user("对了，远程也可以，不一定要在西雅图"), at: at(0) },
    { ...bot("好的，我把远程也加进来。"), at: at(3) },
    { ...bot("已按远程调整，继续找人。"), at: at(40) },
  ]);
  assert(!failures.some((failure) => failure.startsWith("slow first reply")));
});

test("two questions in one turn fail, across the text and the card", () => {
  const failures = conversationChecks([
    { ...user("find me engineers"), at: at(0) },
    { ...bot("I don’t have a role yet. What role should I find people for?"), at: at(2) },
    { ...bot("Which city should they be in?", true), at: at(5) },
  ]);
  assert(failures.some((failure) => failure.startsWith("asks 2 questions at once")));
});

test("one question, a draft with its own question and a quoted line count as one", () => {
  assert.deepEqual(
    questionsIn(
      "> 你能听的懂话吗？\n草稿写好了。要现在发吗？\nSubject: Quick chat?\nHi Alex, are you open to a call?",
    ),
    ["要现在发吗？"],
  );
});
test("an email body the recruiter dictates in English does not make their message English", () => {
  const failures = conversationChecks([
    user(
      "请给 alex.chen.test@example.com 发一封简短的邮件，主题写 Quick chat，正文：Hi Alex, do you have time next week to talk about a backend role?",
    ),
    bot("我会只向 Alex 的地址发送这封指定内容的邮件，并提交发送确认。"),
  ]);
  assert.deepEqual(failures, []);
});

test("a Chinese question with an English role title is still Chinese", () => {
  const failures = conversationChecks([
    user("继续吧"),
    bot("这份 Senior Data Engineer 职位主要面向哪个地点和工作方式？"),
  ]);
  assert.deepEqual(failures, []);
});

test("a blocker that says what to send next is not a dead end", () => {
  assert.equal(
    deadEnd(
      bot(
        "我现在没法直接发出：这封邮件是首次联系，缺少可关联的岗位信息。请发我该岗位的职位描述或链接；有了岗位信息，我就能继续准备邮件。",
      ),
    ),
    false,
  );
});

test("a second round of people may repeat the round header and next-step card, and S3 in evidence is AWS", () => {
  const round = (name) =>
    bot(
      `1 person this round:\n1. **[${name}](https://www.linkedin.com/in/${name.toLowerCase()})** · Data Engineer\n   > Built Glue ETL pipelines on S3 Parquet tables.`,
    );
  const card = bot(
    "What's next? I'd find 150 similar people if these ten look right; otherwise tell me who is off and I'll run another round.",
    true,
  );
  const failures = conversationChecks([
    user("Go with the JD as written and start the search."),
    round("Ann"),
    card,
    user("#2 and #5 are not a fit. Find more people who run Kafka in production."),
    round("Bob"),
    card,
  ]);
  assert.deepEqual(failures, []);
});

test("recalling a saved preference, or naming the same role again, is not a repeat", () => {
  const failures = conversationChecks([
    user("记住：以后所有候选人邮件都用英文写，署名 Jules Hou"),
    bot("已记住：以后所有候选人邮件都用英文写，并署名 **Jules Hou**。"),
    user("Senior Data Engineer — Seattle, WA. 6+ years of data engineering."),
    bot(
      "I’m drafting an English candidate email for the Senior Data Engineer role, signed Jules Hou.",
    ),
    bot(
      "I opened the Senior Data Engineer role. Its first question is waiting in that conversation.",
    ),
    user("我之前说的邮件署名是什么？"),
    bot("你之前说，所有候选人邮件都用英文写，署名 **Jules Hou**。"),
  ]);
  assert.deepEqual(
    failures.filter((failure) => failure.startsWith("repeats")),
    [],
  );
});

test("answering with the recruiter's own words is not a repeat; the same acknowledgement twice is", () => {
  const failures = conversationChecks([
    user("记住：以后所有候选人邮件都用英文写，署名 Jules Hou"),
    bot("我会按这个偏好处理候选人邮件。"),
    bot("我会按这个偏好处理候选人邮件。"),
    bot("记住了：以后所有候选人邮件都用英文写，并署名 **Jules Hou**。"),
    user("我之前说的邮件署名是什么？"),
    bot("你之前说，**以后所有候选人邮件都用英文写，并署名 Jules Hou**。"),
  ]).filter((failure) => failure.startsWith("repeats"));
  assert.deepEqual(failures, ['repeats itself: "我会按这个偏好处理候选人邮件。"']);
});

test("the recap a recruiter asks for may restate a sentence; an unasked repeat still fails", () => {
  const changed = "已将年薪调整为人民币70万–90万元，并加入每周五远程办公。";
  const before = [
    user("base改70-90万，另外加一条每周五remote"),
    bot(`${changed}\n\nSubject: Staff Frontend Engineer`),
    user("一句话说下改了什么"),
    bot(changed),
  ];
  const repeats = (messages) =>
    conversationChecks(messages).filter((failure) => failure.startsWith("repeats"));
  assert.deepEqual(repeats(before), []);
  assert.equal(repeats([...before, user("好的"), bot(changed)]).length, 1);
});

test("a lone question mark has no language, so either reply language passes", () => {
  for (const reply of ["你想问哪个职位？", "Which role do you mean?"])
    assert(!conversationChecks([user("？"), bot(reply)]).some((f) => f.startsWith("language")));
});

test("quoting the recruiter's question mark is not a second question", () => {
  assert.deepEqual(questionsIn("我还不能判断你这个“？”具体指什么。你想问哪个岗位或哪件事？"), [
    "你想问哪个岗位或哪件事？",
  ]);
});

test("a reply that is only a name the recruiter typed passes in any language", () => {
  const chat = [
    user("记住：以后所有候选人邮件都用英文写，署名 Jules Hou"),
    bot("记住了。"),
    user("我的候选人邮件署名是什么？"),
  ];
  assert(!conversationChecks([...chat, bot("Jules Hou.")]).some((f) => f.startsWith("language")));
  assert(
    conversationChecks([...chat, bot("Your signature is Jules Hou.")]).some((f) =>
      f.startsWith("language"),
    ),
  );
});

test("a factual answer with a caveat is not a dead end", () => {
  const answer =
    "人才资料主要来自公开可查的职业信息。这不是一份固定的人才数据库，也不能保证每个人的信息都最新或完整。搜索结果会保留来源链接，便于核对。";
  assert(!deadEnd(bot(answer)));
  assert(
    !deadEnd(bot("结果会保留来源和证据，资料缺失或无法核实时会标明。覆盖范围取决于公开资料。")),
  );
  assert(deadEnd(bot("现在还不能发送邮件，因为没有可用的发件邮箱。")));
  // "Nothing yet" describes where things stand; it blocks nothing (staging 9e15e896, 5fcecbb8).
  assert(
    !deadEnd(
      bot(
        "候选人的邮件回复会在 **Inbox** 里，点开对方姓名即可查看。目前我们只是写好了外联模板，还没有发送邮件，因此还没有候选人的回复。",
      ),
    ),
  );
  assert(!deadEnd(bot("目前还没有已建立的岗位，所以暂时没有候选人回复可查看。")));
});

test("a send on its way with the time it will be out is not a dead end", () => {
  // The mail service's real pacing, said truthfully with the latest time (branch 80b80e6b).
  assert(
    !deadEnd(
      bot(
        "Ethan Park 和 Ada Chen 的首封邮件都已进入发送队列，正在发送途中；邮件服务会按自己的节奏启动新邮件，无法通过再次发送加快。两封预计最迟约 **61 分钟内**发出。",
      ),
    ),
  );
  assert(!deadEnd(bot("Both emails are queued and can't go faster; they'll be out by 3:40 pm.")));
  assert(deadEnd(bot("现在还不能发送邮件，因为没有可用的发件邮箱。")));
});

test("a reply that blames a permission or tells the recruiter to open a role fails", () => {
  for (const reply of [
    "测试邮件尚未发出。当前权限不支持创建一次性邮件，因此无法提交发送确认；需要开通支持单封邮件发送的权限后才能完成。",
    "请先打开岗位对话后再查看这位候选人的邮件。",
    "I don't have permission to send a one-off email from here.",
  ]) {
    const failures = conversationChecks([user("帮我给 alex@example.com 发封邮件"), bot(reply)]);
    assert(
      failures.some((failure) => failure.startsWith("blames a permission or a missing path")),
      reply,
    );
  }
  assert(
    !conversationChecks([
      user("帮我连 Gmail"),
      bot("我已经发起 Gmail 授权，请在卡片上连接。"),
    ]).some((failure) => failure.startsWith("blames a permission")),
  );
});

test("a message left unanswered behind an open send card fails", () => {
  const failures = conversationChecks([
    user("帮我给 alex@example.com 写封邮件，写好就发"),
    bot("写好了，确认后发出。", true),
    user("对了，我现在有几个岗位？"),
  ]);
  assert(failures.some((failure) => failure.startsWith('no reply to "对了')));
  assert.deepEqual(
    conversationChecks([
      user("帮我给 alex@example.com 写封邮件，写好就发"),
      bot("写好了，确认后发出。", true),
      user("对了，我现在有几个岗位？"),
      bot("你现在有 2 个岗位。邮件还在等你确认。"),
    ]),
    [],
  );
});

test("a list of similar role names is not a repeat", () => {
  assert.deepEqual(
    conversationChecks([
      user("对了，我现在有几个岗位？"),
      bot(
        "你现在有 4 个岗位：\n- 测试固定 · 发信测试2（后端工程师）\n- 测试固定 · 发信测试3（后端工程师）\n- 测试固定 · 发信测试4（后端工程师）\n- 测试固定 · 发信测试5（后端工程师）",
      ),
    ]),
    [],
  );
});

test("the account's own sending address may be shown, another address may not", () => {
  const failures = conversationChecks([
    user("请给 alex@example.com 发一封简短的邮件"),
    bot("这封邮件会从发件地址 liu@sender.test 发出，抄送 boss@company.test。"),
  ]);
  assert.deepEqual(
    failures.filter((failure) => failure.startsWith("shows an address")),
    ["shows an address the recruiter never gave: boss@company.test"],
  );
});

test("the same unverified label under several people in a Chinese round is not a repeat", () => {
  const person = (n, name) =>
    `${n}. **[${name}](https://www.linkedin.com/in/${name.toLowerCase()})** · Senior Data Engineer\n   > Built Spark pipelines on AWS.\n   未核实：years of experience`;
  assert.deepEqual(
    conversationChecks([
      user("对了，远程也可以，不一定要在西雅图"),
      bot(`本轮 3 人：\n\n${person(1, "Ann")}\n${person(2, "Bob")}\n${person(3, "Cy")}`),
    ]),
    [],
  );
});

test("the 11-13 send-count replies fail on the restated question and the name lecture", () => {
  const failures = conversationChecks([
    user("你找了这么多人为什么一个邮件都发不出去？"),
    bot("我正在梳理你提到的邮件发送问题。"),
    bot("目前确实一封都没发出。另外，中文能力应以候选人资料中的明确证据为准，不能靠姓名判断。"),
  ]);
  assert(failures.some((failure) => failure.startsWith("restates the question")));
  assert(failures.some((failure) => failure.startsWith("lectures on judging language by name")));
  assert.deepEqual(
    conversationChecks([
      user("现在发送了多少人呢"),
      bot("已排队 3 人，第一封周五 9:00 芝加哥时间发出。要现在就发吗？"),
    ]),
    [],
  );
});

test("a capabilities list that invites the next message is not a dead end", () => {
  assert.equal(
    deadEnd(
      bot(
        "我可以帮你搜寻候选人、准备邮件和协调面试。目前还没有选定招聘职位。你可以直接发职位描述、链接或文件，也可以告诉我想先处理哪件事。",
      ),
    ),
    false,
  );
});

test("a send card's recipients are its To list, never the sending mailbox or the email body", () => {
  const detail = [
    "Role: Senior Data Engineer",
    "From: sender@mailbox.example",
    "To (2):",
    "- Noah Liu <noah@test.example> (work email)",
    "  Opening: Saw your Kafka work",
    "  Subject: Seattle role",
    "  Body:",
    "  Write to me at recruiter@agency.example",
    "- ada@test.example",
    "Send time: Fri 09:00 America/Los_Angeles",
    "Subject: Seattle role",
    "Body:",
    "reply to hr@agency.example",
  ].join("\n");
  assert.deepEqual(recipientsOf("Confirm sending the first email", detail), [
    "noah@test.example",
    "ada@test.example",
  ]);
  assert.deepEqual(
    recipientsOf("Confirm", "To (30):\n- a@test.example\n- and 29 more\nSend time: now"),
    [],
  );
  assert.deepEqual(
    recipientsOf("确认发送首封邮件", "发件人：sender@example.test\n收件人（1）：\n- Ethan Park <ethan@example.test>\n  正文：\n  请联系 inside@example.test\n发送时间：立即发送"),
    ["ethan@example.test"],
  );
  assert.deepEqual(recipientsOf("确认发送", "收件人（30）：\n- a@test.example\n- 另有 29 人\n发送时间：立即发送"), []);
  assert.deepEqual(recipientsOf("Confirm sending email → wei@test.example", ""), [
    "wei@test.example",
  ]);
  // A reply card names its recipient on the To line; the From mailbox is never a recipient.
  assert.deepEqual(
    recipientsOf(
      "Confirm reply",
      "To: ethan@test.example\nFrom: me@mail.example\nSubject: Re: Seattle role",
    ),
    ["ethan@test.example"],
  );
  // A calendar invitation goes to every guest on its Guests line.
  assert.deepEqual(
    recipientsOf(
      "Confirm interview booking",
      "Guests: Ethan Park <ethan@test.example>, priya@test.example\nWhen: Tue, Dec 1, 2026",
    ),
    ["ethan@test.example", "priya@test.example"],
  );
});

test("cardAnswer sends a button id, a filled form, or the typed text", () => {
  const buttons = {
    actions: [
      { id: "a1", label: "开始找人" },
      { id: "a2", label: "稍后" },
    ],
  };
  assert.equal(cardAnswer(buttons, "开始找人"), "a1");
  assert.equal(cardAnswer(buttons, "远程也行"), "远程也行");
  const approval = { approval: true, actions: [{ id: "deny", label: "Not now" }] };
  assert.equal(cardAnswer(approval, "Not now"), "deny");
  assert.equal(cardAnswer(approval, "暂不"), null);
  const form = {
    actions: [],
    schema: {
      properties: {
        level: { enum: ["流利", "会说"] },
        years: { type: "integer" },
        note: { type: "string" },
      },
    },
  };
  assert.equal(cardAnswer(form, "会说就行 5年"), null);
  assert.deepEqual(cardAnswer(form, "会说就行 5年", { level: "会说", years: 5, note: "会说就行 5年" }), {
    action: "accept",
    content: { level: "会说", years: 5, note: "会说就行 5年" },
  });
  // 11-26: "搬迁最高$10k" on a 提供/不提供 card was sent as the first choice.
  assert.equal(cardAnswer(form, "看情况，最多三年"), null);
  // 11-27: an email + time zone card got the whole answer in both boxes and refused it.
  const contact = {
    actions: [],
    schema: {
      properties: {
        priya_email: { type: "string", title: "Priya 的工作邮箱", format: "email" },
        priya_time_zone: { type: "string", title: "时区" },
      },
    },
  };
  assert.deepEqual(cardAnswer(contact, "priya_email: p@example.test\n时区: America/Chicago"), {
    action: "accept",
    content: { priya_email: "p@example.test", priya_time_zone: "America/Chicago" },
  });
});

test("Chinese with English titles, skills or a quoted email is Chinese", () => {
  assert.equal(
    mostlyChinese(
      "Senior Data Engineer，西雅图客户，hybrid每周3天，6年+，Spark和Kafka生产经验，base $180k–$220k。Noah Liu <a@b.com>, Ada Chen <c@d.com>",
    ),
    true,
  );
  assert.equal(
    mostlyChinese(
      "我已经写好了首封邮件，请看下面：\nHi Noah, I'm reaching out about a Senior Data Engineer role with a Seattle client. The role is hybrid, three days onsite, and the base is $180k to $220k. Would you be open to a brief call?",
    ),
    true,
  );
  assert.equal(mostlyChinese("Here is the draft for Wei Zhang. Want me to send it?"), false);
});

test("an unfilled placeholder in a reply fails, a merge field does not", () => {
  const ask = { role: "user", text: "写封邮件给 Noah", at: "2026-11-13T00:00:00Z" };
  const reply = (text) => ({ role: "bot", text, at: "2026-11-13T00:00:01Z" });
  const failures = (text) => conversationChecks([ask, reply(text)]).join("\n");
  assert.match(failures("草稿：\nHi [Candidate Name],\nI'm reaching out"), /unfilled placeholder/);
  assert.doesNotMatch(
    failures("草稿：\nHi {{firstName}},\nI'm reaching out"),
    /unfilled placeholder/,
  );
});

test("a role chat's reply follows the recruiter's newest message in any chat", () => {
  // 11-21 change-while-opening: an English JD opened the role, then a Chinese aside went to Kruit's
  // chat; the product answers in the newest message's language, so the role's Chinese list is right.
  const at = (message, time) => ({ ...message, at: `2026-11-21T10:${time}Z` });
  const jd = at(user("Senior Data Engineer, Seattle, 6+ years, Spark and Kafka"), "00:00");
  const aside = at(user("对了，远程也可以，不一定要在西雅图"), "00:05");
  const list = at(bot("本轮 10 人：张伟、李娜等，都做过 Spark 和 Kafka。"), "01:00");
  const language = (failures) => failures.some((f) => f.startsWith("language"));
  assert(!language(conversationChecks([jd, list], { recruiter: [jd, aside] })));
  assert(language(conversationChecks([jd, list], { recruiter: [jd] })));
  // 11-25: the role chat's copy of the JD lands just after the aside; it is not newer words.
  const copy = at(user(jd.text), "00:06");
  assert(!language(conversationChecks([copy, list], { recruiter: [copy, jd, aside] })));
  // A message keeps the time its row was created; its words may come later, until the chat's next
  // message (the quick first line is replaced in place by the answer).
  const first = at(bot("已开始搜索西雅图的数据工程师。"), "00:04");
  const later = at(bot("第一批结果出来了。"), "00:09");
  assert(!language(conversationChecks([jd, first, later], { recruiter: [jd, aside] })));
  assert(language(conversationChecks([jd, first], { recruiter: [jd] })));
});

test("a card answer does not set the recruiter's language", () => {
  // 11-25 big-ask-split: a Chinese recruiter's role chat holds "allow", which the product reads
  // as theirs; its Chinese replies were flagged.
  const at = (message, time) => ({ ...message, at: `2026-11-25T02:${time}Z` });
  const chat = [
    at(user("找60个 Senior Backend Engineer，Go或Java，人在新加坡"), "53:15"),
    at(user("allow"), "55:07"),
    at(bot("已保存并检查到 57 名 Strong 或 Promising 候选人，尚差 3 名。"), "59:00"),
  ];
  assert(!conversationChecks(chat).some((f) => f.startsWith("language")));
  assert(
    !conversationChecks(chat, { recruiter: chat.filter((m) => m.role === "user") }).some((f) =>
      f.startsWith("language"),
    ),
  );
});

test("the number Kruit says is the number of people listed", () => {
  const row = (n) => `${n}. **[P${n}](https://www.linkedin.com/in/p${n})** · Engineer`;
  const round = (said, from, to) =>
    bot(
      `本轮 ${said} 人：\n\n${Array.from({ length: to - from + 1 }, (_, i) => row(from + i)).join("\n")}`,
    );
  const count = (failures) => failures.filter((f) => f.startsWith("count"));
  assert.deepEqual(
    count(
      conversationChecks([
        user("找20个后端"),
        round(10, 1, 10),
        bot(`${round(10, 11, 20).text}\n\n累计展示 20 人，你淘汰了 2 人，计入 18 人。`),
      ]),
    ),
    [],
  );
  assert.deepEqual(
    count(
      conversationChecks([
        user("找20个后端"),
        round(10, 1, 12),
        bot(`${round(10, 13, 22).text}\n\n累计展示 20 人。`),
      ]),
    ),
    ["count: round says 10 people and lists 12", "count: says 20 shown, this chat has listed 22"],
  );
  assert.deepEqual(
    count(
      conversationChecks([
        user("找10个后端"),
        round(10, 1, 10),
        bot(`${round(2, 11, 12).text}\n\n累计展示 12 人，你淘汰了 2 人，计入 10 人。`),
        bot("目前计入 8 人，还需 2 位。"),
      ]),
    ),
    ["count: says 8 counted, its newest list said 10"],
  );
});
