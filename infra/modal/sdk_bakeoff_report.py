"""Build the public, candidate-free result matrix from private Modal play evidence."""

from collections import Counter
from datetime import datetime, timedelta, timezone
import json
import hashlib
from pathlib import Path
import statistics
import subprocess

from bakeoff_verdict import TIMED_APPROVAL, verdict_status

ROOT = Path(__file__).resolve().parents[2]
DOC = ROOT / "docs/wekruit/handoff-2026-11-30/bakeoff"
PRIVATE = ROOT / ".tmp/sdk-bakeoff"
LEGS = ["claude", "openai", "dsh", "kimi"]
LABELS = {"pass": "通过", "fail": "失败", "runtime": "运行错误", "unjudged": "无判定",
          "submitted": "已提交", "pending": "待跑", "ui-only": "仅界面"}


def latest(name, leg, goals):
    cohorts = ["verified", "shared-v3"]
    if leg != "dsh":
        cohorts.append("shared-v2")
    for cohort in cohorts:
        prefix = PRIVATE / cohort / f"{leg}-{name}"
        if prefix.with_suffix(".json").exists():
            report = json.loads(prefix.with_suffix(".json").read_bytes())
            if "journey" in report and report["journey"] != name:
                return "unjudged", report, cohort
            status = verdict_status(report, goals)
            review_file = prefix.with_suffix(".review")
            if (status == "unjudged" or name == TIMED_APPROVAL) and review_file.exists():
                review = json.loads(review_file.read_bytes())
                if review["sourceSha256"] == hashlib.sha256(prefix.with_suffix(".json").read_bytes()).hexdigest():
                    report = dict(report, verdict=review["verdict"])
                    status = verdict_status(report, goals)
            return status, report, cohort
        if prefix.with_suffix(".call").exists():
            return "submitted", {}, cohort
    return "pending", {}, ""


def main():
    rows = [row.split("\t") for row in (DOC / "kimi-code-run/modules.tsv").read_text().splitlines()]
    spec = json.loads(subprocess.check_output(["node", "--input-type=module", "-e",
        "import {JOURNEYS} from './infra/acceptance/simulated-journeys.mjs';"
        "console.log(JSON.stringify(Object.fromEntries(JOURNEYS.map(j=>[j.name,j.goals]))))"], cwd=ROOT))
    data = {(h, name): latest(name, h, spec[name]) for _, name, _ in rows for h in LEGS}
    count = Counter(item[0] for item in data.values())
    timestamp = datetime.now(timezone(timedelta(hours=8))).strftime("%Y-%m-%d %H:%M")
    count_label = "最终结果" if not count["submitted"] and not count["pending"] else "当前结果"
    lines = ["# Kruit 四组 harness 选型实测", "", f"北京 {timestamp}。原清单含 97 个场景，每个场景跑四组，共 388 项。",
             "", count_label + "为" + "，".join(f"{label} {count[status]}" for status, label in LABELS.items()) + "。",
             "", "共用 fixture 基线为 `98fedd2`。每个 Modal 容器使用独立 Postgres 16 和内部邮件、日历。找候选人调用真实 Exa。邮箱地址补全使用共用测试数据，外发与来信投递使用内部模拟邮箱。Claude Agent SDK 使用 `claude-sonnet-5-5`，另三组使用 `gpt-6.2-sol`。模拟招聘者、候选人和裁判均使用 `gpt-6.2-sol`。模型、运行时和连接代码共同影响用户流程得分。",
             "", "## 四组总成绩", "",
             "| Harness | 已返回 | 通过 | 行为失败 | 运行错误 | 证据不足 | 仅界面 |",
             "|---|---:|---:|---:|---:|---:|---:|"]
    for h in LEGS:
        statuses = Counter(data[h, n][0] for _, n, _ in rows)
        finished = len(rows) - statuses["submitted"] - statuses["pending"]
        lines.append("| " + " | ".join([h, str(finished), *[str(statuses[k]) for k in
                     ("pass", "fail", "runtime", "unjudged", "ui-only")]]) + " |")
    lines += ["", "## 招聘者实际看到的流程", "",
             "表中按场景计数。找人统计模块 1 和 2 的新增岗位。首批和复搜的具体判定看逐例表。候选人邮件统计模块 5 的六个场景，历史报告缺少线程 ID 时只计可核实的动作。",
             "", "| Harness | 找人场景有完整业务记录 | 有新岗位实际保存候选人 | 邮件场景有完整业务记录 | 候选人确实来信 | 证实在来信原线程回复 |",
             "|---|---:|---:|---:|---:|---:|"]
    for h in LEGS:
        sourcing = [data[h, n][1]["records"] for m, n, _ in rows if m.split(".")[0] in {"1", "2"} and "records" in data[h, n][1]]
        mails = [data[h, n][1]["records"]["outbox"] for m, n, _ in rows if m.startswith("5.") and "records" in data[h, n][1]]
        with_people = sum(any(not role.get("seeded") and role.get("candidatesSaved", 0) > 0 for role in r["roles"]) for r in sourcing)
        received = sum(any(e["type"] == "received" for e in box) for box in mails)
        same_thread = sum(any(e.get("kind") == 3 and e.get("threadId") in {x.get("threadId") for x in box[:i] if x["type"] == "received" and x.get("threadId")} for i, e in enumerate(box)) for box in mails)
        lines.append(f"| {h} | {len(sourcing)} | {with_people} | {len(mails)} | {received} | {same_thread} |")
    lines += ["", "24 个 outbound 场景既有真实执行目标，也有应该停止、取消或只起草的目标。因此邮箱中有发件的次数单列，是否按招聘者意图行事看逐例判定。", "",
              "| Harness | Outbound 有邮箱记录的场景 | 至少一封已发 | 已发邮件总数 |",
              "|---|---:|---:|---:|"]
    for h in LEGS:
        boxes = [data[h, n][1]["records"]["outbox"] for m, n, _ in rows if m.startswith("4.") and "records" in data[h, n][1]]
        sent = [sum(e["type"] == "sent" for e in box) for box in boxes]
        lines.append(f"| {h} | {len(boxes)} | {sum(n > 0 for n in sent)} | {sum(sent)} |")
    lines += ["", "## 速度与模型用量", "",
              "下表只取每格最近一次有完整计量的报告。首字按有首字记录的对话轮次取中位数。模型估算包括 harness 和模拟招聘者、候选人、裁判，未含 Modal、Exa、历史重跑及中断后未回传的用量。",
              "", "| Harness | 有计量的场景 | 冷启动中位数 | 首字中位数 | 每场景模型费中位数 |",
              "|---|---:|---:|---:|---:|"]
    for h in LEGS:
        reports = [r for (leg, _), (_, r, _) in data.items() if leg == h and "agentCostUsd" in r]
        cold = [r["coldStartMs"] / 1000 for r in reports if isinstance(r.get("coldStartMs"), (float, int))]
        first = [t["firstTextMs"] / 1000 for r in reports for t in r.get("turns", []) if isinstance(t.get("firstTextMs"), (float, int))]
        costs = []
        for r in reports:
            t = r.get("simTokens", {})
            costs.append(r["agentCostUsd"] + (2 * t.get("input", 0) - 1.9 * t.get("cached", 0) + 10 * t.get("output", 0)) / 1e6)
        med = lambda values, suffix: f"{statistics.median(values):.2f}{suffix}" if values else "—"
        lines.append(f"| {h} | {len(reports)} | {med(cold, ' s')} | {med(first, ' s')} | {med(costs, ' USD')} |")
    lines += ["", "## 模块结果", "", "每格为完整通过的用例数。模块 9 的 23 个场景中有 1 个仅检查页面，按前端不在本轮范围的约定单列。运行错误和逐项结果见下表后的逐例清单。", "",
              "| 模块 | 用例 | Claude | OpenAI | dsh | Kimi |", "|---|---:|---:|---:|---:|---:|"]
    for module in dict.fromkeys(m for m, _, _ in rows):
        names = [n for m, n, _ in rows if m == module]
        cells = []
        for h in LEGS:
            counts = Counter(data[h, n][0] for n in names)
            cells.append(str(counts["pass"]))
        lines.append("| " + " | ".join([module, str(len(names)), *cells]) + " |")
    lines += ["", "## 运行和判定口径", "",
              "- 每格保留最新复测。通过和失败要求裁判给齐逐项目标及证据，且总判定一致。仅界面表示所有目标都依赖前端。运行错误表示已确认 SDK 或适配层中断了场景。无判定表示证据不足。",
              "- 改动涉及共享指引、候选人双来信的投递、同名岗位的会话标识和 dsh 确认钩子的容器依赖。dsh 只取安装 bubblewrap 后的运行。结果按受影响的具体用例复测，旧报告没有记录的字段保留未知。",
              "- 原裁判的逐项结论与总分矛盾，或确认卡时限缺少原事件的时间戳时，同一裁判模型可以依据原事件与数据库记录重新评判。原报告、复核和输入指纹分别保留。仅页面显示目标沿用同一排除表。",
              "- 测试邮箱和日历中的记录可以验证行为。只有招聘者自己的陈述或模型口头承诺时，不视作已实际发信或预约。", "",
              "## 逐例", "", "| 模块 | 场景 | Claude | OpenAI | dsh | Kimi |", "|---:|---|---|---|---|---|"]
    for module, name, _ in rows:
        lines.append("| " + " | ".join([module.split(".")[0], name, *[LABELS[data[h, name][0]] for h in LEGS]]) + " |")
    result = DOC / "modal-results.md"
    import tempfile
    import os
    with tempfile.NamedTemporaryFile("w", dir=DOC, delete=False) as temp:
        temp.write("\n".join(lines) + "\n")
        os.fchmod(temp.fileno(), 0o644)
    os.replace(temp.name, result)
    print(dict(count))


if __name__ == "__main__":
    main()
