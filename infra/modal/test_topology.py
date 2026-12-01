import unittest
from infra.modal.topology import split_database_budget


class TopologyTests(unittest.TestCase):
    def test_split_urls_are_verified_not_just_different_strings(self):
        good = {"DATABASE_URL": "postgres://test:synthetic@localhost:6543/test",
                "REALTIME_DATABASE_URL": "postgres://test:synthetic@localhost:5432/test"}
        self.assertEqual(split_database_budget(good)["worker"]["DB_POOL_MAX"], "20")
        for bad in ({}, {**good, "DATABASE_URL": good["REALTIME_DATABASE_URL"]},
                    {**good, "REALTIME_DATABASE_URL": good["DATABASE_URL"]}):
            with self.assertRaises(ValueError):
                split_database_budget(bad)


class RuntimeBudgetTests(unittest.TestCase):
    def test_existing_runtime_uses_strict_split_url_validation(self):
        import ast
        from pathlib import Path
        tree = ast.parse(Path("infra/modal/app.py").read_text())
        function = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == "service_budget")
        scope = {"split_database_budget": split_database_budget, "SERVICE_ENV": {"legacy": True}}
        exec(compile(ast.Module(body=[function], type_ignores=[]), "service_budget", "exec"), scope)
        budget = scope["service_budget"]
        self.assertEqual(budget({"DATABASE_URL": "postgres://localhost:5432/test"}), {"legacy": True})
        with self.assertRaises(ValueError):
            budget({"DATABASE_URL": "postgres://localhost:5432/test", "REALTIME_DATABASE_URL": "postgres://other:5432/test"})
        self.assertEqual(budget({"DATABASE_URL": "postgres://localhost:6543/test", "REALTIME_DATABASE_URL": "postgres://localhost:5432/test"})["api"]["DB_POOL_MAX"], "20")
