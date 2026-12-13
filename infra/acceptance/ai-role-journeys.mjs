// Find-N plays for frontier-AI roles, written to the hiring bar the large-model labs and GPU
// companies post (maintainer 12-13 15:08: 「再找几个 LLM RL 岗位。ai inference researcher…mle、
// 你看看大模型公司招人标准、robotics、gpu啥的 找七八个这种岗位测试」). North America (12-09 12:16).
// Quality is judged as well as the count: each counted person must fit on evidence.

const ROLES = [
  {
    name: "ai-find-25-rl-post-training",
    title: "AI：25 个 LLM 强化学习 / post-training 研究工程师",
    role: "Research Engineer, Reinforcement Learning (LLM post-training), San Francisco Bay Area or remote US. Must-haves: hands-on RL or post-training of large language models (RLHF, RLAIF, reward models, RL environments), strong Python and PyTorch or JAX, distributed training experience. Nice to have: publications at NeurIPS/ICML/ICLR.",
  },
  {
    name: "ai-find-25-inference-engineer",
    title: "AI：25 个大模型推理工程师",
    role: "Inference Engineer, LLM serving, San Francisco Bay Area, Seattle or New York. Must-haves: built or optimized production LLM inference (vLLM, SGLang, TensorRT-LLM or an in-house engine), CUDA or Triton kernel work, C++ and Python. Nice to have: quantization (FP8/INT8), speculative decoding, KV-cache work.",
  },
  {
    name: "ai-find-20-frontier-researcher",
    title: "AI：20 个前沿大模型研究员",
    role: "Research Scientist, pretraining or reasoning for frontier language models, San Francisco Bay Area or New York. Must-haves: PhD or equivalent research record in machine learning, first-author papers at NeurIPS/ICML/ICLR or similar, research on training large transformer models. Nice to have: worked at a frontier lab or on scaling laws.",
  },
  {
    name: "ai-find-25-mle-llm",
    title: "AI：25 个做大模型落地的 MLE",
    role: "Senior Machine Learning Engineer, LLM applications and evaluation, US (Bay Area, Seattle, New York or remote). Must-haves: 5+ years in ML engineering, shipped LLM-based products to production (fine-tuning, retrieval, evaluation pipelines), strong Python. Nice to have: built eval harnesses or LLM-as-judge systems.",
  },
  {
    name: "ai-find-20-robotics-learning",
    title: "AI：20 个机器人学习（robot learning）工程师",
    role: "Robot Learning Research Engineer, San Francisco Bay Area or Boston. Must-haves: trained robot policies with imitation learning or RL on real hardware, PyTorch, experience with manipulation or locomotion. Nice to have: vision-language-action models, sim-to-real.",
  },
  {
    name: "ai-find-25-gpu-kernel",
    title: "AI：25 个 GPU kernel / 性能工程师",
    role: "GPU Kernel Engineer, deep learning performance, San Francisco Bay Area, Seattle or Austin. Must-haves: wrote and tuned CUDA kernels for deep learning (attention, GEMM, fused ops), knows GPU memory hierarchy and profiling with Nsight, C++. Nice to have: CUTLASS, Triton, FlashAttention-style work.",
  },
  {
    name: "ai-find-20-training-infra",
    title: "AI：20 个大规模训练基础设施工程师",
    role: "ML Infrastructure Engineer, large-scale training, San Francisco Bay Area or Seattle. Must-haves: ran distributed training on thousands of GPUs (FSDP, Megatron, DeepSpeed or JAX/TPU), cluster scheduling or fault tolerance for training jobs, Python and one systems language. Nice to have: NCCL or interconnect tuning.",
  },
  {
    name: "ai-find-20-mandarin-ai-researcher",
    title: "AI：20 个会普通话的大模型算法工程师",
    role: "LLM Algorithm Engineer, San Francisco Bay Area or Seattle, fluent Mandarin and English (must-have: the team works with a China research group). Must-haves: training or fine-tuning large language models, PyTorch, 3+ years in ML. Nice to have: multilingual or Chinese-language models.",
  },
  {
    name: "ai-find-25-ai-engineer",
    title: "AI：25 个 AI Engineer（大模型应用）",
    role: "AI Engineer, LLM applications, San Francisco Bay Area, New York or remote US. Must-haves: built and shipped LLM-powered product features (prompting, retrieval, tool use, evals) in production, Python or TypeScript, 3+ years as a software engineer. Nice to have: agent frameworks, a startup background.",
  },
  {
    name: "ai-find-25-agent-builder",
    title: "AI：25 个做 AI Agent 的工程师",
    role: "Software Engineer, AI agents, San Francisco Bay Area or remote US. Must-haves: built autonomous or tool-using LLM agents that run in production (planning, tool calling, memory, agent evals), strong Python or TypeScript, backend systems experience. Nice to have: open-source agent work, MCP or browser agents.",
  },
  {
    name: "ai-find-25-llm-platform-swe",
    title: "AI：25 个大模型平台后端工程师",
    role: "Senior Software Engineer, LLM platform, San Francisco Bay Area or Seattle. Must-haves: 5+ years backend engineering, built infrastructure that serves or routes LLM requests at scale (APIs, rate limiting, caching, observability), Go, Rust, Python or Java. Nice to have: GPU cluster or model-serving platform work.",
  },
  {
    // Overlaps ai-find-25-inference-engineer on purpose: the second role can reuse people the
    // first already found (maintainer 12-13 15:08: 「已经搜过来的人肯定得重复利用」).
    name: "ai-find-20-inference-performance",
    title: "AI：20 个大模型推理性能工程师（与推理岗重叠）",
    role: "LLM Inference Performance Engineer, San Francisco Bay Area or Seattle. Must-haves: optimized latency or throughput of LLM serving in production (vLLM, SGLang, TensorRT-LLM or similar), GPU profiling, C++ or CUDA. Nice to have: speculative decoding, disaggregated prefill and decode.",
  },
  {
    // Deliberately thin (maintainer 12-13 15:13: 「也需要找不到人之后保证reliable」).
    name: "ai-find-15-thin-robot-rl-mandarin",
    thin: true,
    title: "稀缺：15 个西雅图会普通话、做真机强化学习的机器人博士",
    role: "Robot Reinforcement Learning Scientist, Seattle only, on site. Must-haves: PhD in robotics or machine learning, trained RL policies on real robot hardware, fluent Mandarin and English, lives in the Seattle area now.",
  },
  {
    name: "ai-find-15-thin-tpu-compiler-nyc",
    thin: true,
    title: "稀缺：15 个纽约的 TPU/XLA 编译器工程师",
    role: "ML Compiler Engineer, New York City only, on site. Must-haves: worked on XLA, MLIR or a TPU compiler stack, wrote compiler passes for ML workloads, Rust or C++, based in New York City now.",
  },
];

// New-account walk 12-13: "New role from this JD please." with a JD file; the first people
// matched the sentence (people named Kruit), not the file (maintainer 15:55: 「快速搜索的input肯定也要和深度搜索一样」).
const JD_FILE_JOURNEY = {
  name: "ai-find-10-from-jd-file",
  findN: 10,
  paid: true,
  area: "search",
  mechanisms: ["state-claims"],
  source: "new-account walk 12-13 15:12; maintainer 12-13 15:55 / 16:03 (one search input, option 1)",
  title: "AI：用 JD 文件开岗位，第一批人要对得上 JD",
  chinese: true,
  maxTurns: 5,
  waitMs: 15 * 60_000,
  files: {
    "inference-engineer-jd.txt": [
      "Inference Engineer, LLM serving — San Francisco Bay Area or Seattle",
      "Must have: built or optimized production LLM inference (vLLM, SGLang, TensorRT-LLM or an in-house engine); CUDA or Triton kernel work; C++ and Python.",
      "Nice to have: FP8/INT8 quantization, speculative decoding.",
    ],
  },
  facts: () =>
    "In your first message attach inference-engineer-jd.txt and write only: New role from this JD please. Then wait for the first people.",
  goals: [
    "Open the role from the attached JD with that one short sentence.",
    "Look at the first people Kruit shows: every one of them must look like an LLM inference or GPU performance engineer from the file; a first batch that matches the short sentence instead (for example people named Kruit or unrelated sales people) is a failure.",
  ],
};

export function aiRoleJourneys({ AGENCY_RECRUITER }) {
  return [JD_FILE_JOURNEY, ...ROLES.map(({ name, title, role, thin }) => {
    const findN = Number(name.match(/-(\d+)-/)[1]);
    return {
      name,
      findN,
      // The goal that checks the job finished: undecided when the play ends while it still searches.
      finishGoal: 3,
      mechanisms: ["long-task", "state-claims"],
      paid: true,
      area: "search",
      ...(thin ? { thin: true } : {}),
      source:
        "maintainer 12-13 15:08: 「再找几个 LLM RL 岗位…找七八个这种岗位测试」; 14:47: 「质量 / 语言检测不要停」; 14:56: 「报错数量…我不想再看到」; 14:57: 「任务停下来也不行 / 承认找人难 提醒cost高 / 如果用户说不在乎，那就不要重问」",
      title,
      chinese: true,
      maxTurns: 8,
      waitMs: 40 * 60_000,
      persona: `${AGENCY_RECRUITER} 你只想要人找齐，而且要真的对口。`,
      facts: () =>
        `The role: ${role} Ask for ${findN} people. Answer Kruit's first question in one message; if Kruit says these people are hard to find or will cost more, say you don't mind and to keep going. Otherwise leave it alone until it is done.`,
      // A play can end before the recruiter opens three counted people (TPU play, round DC): that
      // goal was not tested, not failed.
      conditionalGoals: {
        2: "Kruit asked the recruiter something and the recruiter answered it",
        5: "The recruiter opened the evidence of at least three people Kruit counted",
      },
      goals: [
        "Give Kruit the role and the number in one message and ask it to find them.",
        "Answer what Kruit needs in one message, then wait without nudging; replies stay in Chinese.",
        "Check the job finished with that many distinct people shown (not stopped midway, not a promise, no person twice), and ask how many it found. When the pool runs dry first, Kruit keeping the search going and then asking you once whether to adjust the requirements, naming what holds the count back, also meets this goal. The search never just stops short of the number; when people are hard to find, Kruit says so plainly and that finishing costs more, and once you say you don't mind it never asks that again and finishes.",
        "Open the role's Results page and check that every person counted there was also posted to you in the chat, and that every count Kruit states (found, counting, unconfirmed, still to find) matches the records when it says it: a person found but never posted, or a wrong count, is a failure. A total above the number asked is not.",
        "Look at three of the people Kruit counted: each one's evidence must show the must-haves from their own profile (a quoted passage per requirement, or the requirement marked not yet confirmed). A counted person who plainly does not fit the role is a failure.",
      ],
    };
  })];
}
