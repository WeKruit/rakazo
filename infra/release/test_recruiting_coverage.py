import csv
import re
import unittest
from pathlib import Path


DOCS = Path(__file__).resolve().parents[2] / "docs" / "wekruit"
HANDOFF = DOCS / "handoff-2026-11-30"
BAKEOFF = HANDOFF / "bakeoff"


class RecruitingCoverage(unittest.TestCase):
    """Keep the module board connected to its independently authored source records."""

    @classmethod
    def setUpClass(cls):
        cls.board = (DOCS / "recruiting-kanban.md").read_text()
        cls.matrix = (BAKEOFF / "recruiting-scenario-matrix.md").read_text()
        cls.cards = re.findall(r"^\| (M\d+) [^|]+? · (K\d+(?:、K\d+)*) \|", cls.board, re.M)
        cls.modules = {module for module, _ in cls.cards}
        cls.scenarios = re.findall(
            r"^### ([A-Z]+-\d+)\s[^\n]*\n(.*?)(?=^### |\Z)", cls.matrix, re.M | re.S
        )

    def test_one_card_per_requirement_and_one_status_per_card(self):
        requests = re.findall(r"^\| (K\d+) \|", self.board, re.M)
        self.assertTrue(requests)
        self.assertEqual(len(requests), len(set(requests)), "duplicate request ID")
        self.assertEqual(len(self.cards), len(self.modules), "duplicate module card")
        self.assertCountEqual(
            requests, [key for _, keys in self.cards for key in keys.split("、")]
        )
        status_table = re.search(r"^\| 进行中 \|[^\n]*(?:\n\|[^\n]*)+", self.board, re.M).group()
        self.assertCountEqual(self.modules, re.findall(r"\bM\d+\b", status_table))

    def test_status_cards_open_their_evidence_and_local_links_resolve(self):
        links = re.findall(r"\[(M\d+) [^\]]+\]\(#(m\d+)\)", self.board)
        self.assertCountEqual(self.modules, [module for module, _ in links])
        for module, anchor in links:
            self.assertEqual(anchor, module.lower())
            self.assertRegex(self.board, rf'(?m)^\| {module} [^|]+ \| <a id="{anchor}"></a>')
        for target in re.findall(r"\[[^\]]+\]\(([^)]+)\)", self.board):
            path = target.split("#", 1)[0]
            if path and not path.startswith(("https://", "http://")):
                self.assertTrue((DOCS / path).is_file(), target)

    def test_each_scenario_has_the_same_owner_in_its_index_and_acceptance(self):
        listed = []
        for owner, links in re.findall(r"^\| (M\d+) [^|]+\| ([^|]+) \|", self.matrix, re.M):
            self.assertIn(owner, self.modules)
            for case, anchor in re.findall(r"\[([A-Z]+-\d+)\]\(#([a-z]+-\d+)\)", links):
                self.assertEqual(anchor, case.lower())
                listed.append((case, owner))
        detailed = []
        for case, body in self.scenarios:
            owners = re.findall(r"^\| 主责 \| (M\d+)\b", body, re.M)
            self.assertEqual(len(owners), 1, case)
            self.assertIn("| 通过条件 |", body, case)
            self.assertIn("| 可复核原件 |", body, case)
            detailed.append((case, owners[0]))
        anchors = re.findall(r'^<a id="([a-z]+-\d+)"></a>', self.matrix, re.M)
        self.assertTrue(detailed)
        self.assertEqual(len(detailed), len({case for case, _ in detailed}))
        self.assertCountEqual(anchors, [case.lower() for case, _ in detailed])
        self.assertCountEqual(listed, detailed)

    def test_every_original_journey_and_expectation_has_a_regression_owner(self):
        coverage = BAKEOFF / "recruiting-historical-coverage.csv"
        with coverage.open(encoding="utf-8-sig", newline="") as source:
            rows = list(csv.DictReader(source))
        journeys = (BAKEOFF / "kimi-code-run" / "modules.tsv").read_text().splitlines()
        expectations = (HANDOFF / "expectations-journeys.md").read_text()
        original = [("历史旅程", line.split("\t")[1]) for line in journeys]
        for key in re.findall(r"^\| ([ESFP]\d+)\b", expectations, re.M):
            original.append(("原始期望", key))
        self.assertCountEqual(original, [(row["类别"], row["ID"]) for row in rows])
        scenario_owners = {
            case: re.search(r"^\| 主责 \| (M\d+)\b", body, re.M).group(1)
            for case, body in self.scenarios
        }
        for row in rows:
            with self.subTest(original=row["ID"]):
                owner = row["回归主责模块"]
                self.assertIn(owner, self.modules)
                for key, allowed in (
                    ("协作模块", self.modules - {owner}),
                    ("共用判据的组合情景", set(scenario_owners)),
                ):
                    entries = row[key].split(" / ") if row[key] else []
                    self.assertEqual(len(entries), len(set(entries)))
                    self.assertLessEqual(set(entries), allowed)
                participants = {owner, *row["协作模块"].split(" / ")}
                for case in filter(None, row["共用判据的组合情景"].split(" / ")):
                    self.assertIn(scenario_owners[case], participants)
