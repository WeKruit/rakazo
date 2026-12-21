from unittest import TestCase

from infra.modal.branch_backend import search_access


class BranchSearchAccess(TestCase):
    def test_bounded_assessments_share_the_claude_proxy_and_require_an_explicit_request(self):
        bounded = {"RAKAZO_LAUNCH_TOTAL_TARGETS": "10"}
        enabled = {**bounded, "RAKAZO_LAUNCH_PROFILE_JUDGE": "1"}
        self.assertEqual(search_access({}, False, "claude"), ((), []))
        for settings, search, runtime in [
            ({"RAKAZO_LAUNCH_PROFILE_JUDGE": "1"}, True, "claude"),
            ({**enabled, "RAKAZO_LAUNCH_TOTAL_TARGETS": ""}, True, "claude"),
            (enabled, False, "claude"),
            (enabled, True, "pi"),
        ]:
            with self.assertRaisesRegex(ValueError, "bounded"):
                search_access(settings, search, runtime)
        names, hosts = search_access(bounded, True, "claude")
        self.assertEqual(names, ("EXA_API_KEY",))
        self.assertEqual(hosts, ["mcp.exa.ai", "api.exa.ai"])
        names, hosts = search_access(enabled, True, "claude")
        self.assertIn("TYPESAFE_API_KEY", names)
        self.assertEqual(hosts, ["mcp.exa.ai", "api.exa.ai", "api.typesafe.ai"])
