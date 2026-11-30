import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch
import subprocess
from infra.modal import service_runtime
from infra.modal.service_runtime import ServiceRuntime


class ServiceRuntimeTests(unittest.TestCase):
    def runtime(self):
        runtime = ServiceRuntime()
        runtime.root = Path("/synthetic")
        runtime.release_profile = "production"
        runtime.service_budget = lambda env: {"api": {"DB_POOL_MAX": "20"}, "worker": {"DB_POOL_MAX": "20"}}
        return runtime

    def test_api_and_worker_can_start_independently_without_cross_spawning(self):
        for service, ports in (("api", [3100, 8000]), ("worker", [8001])):
            with self.subTest(service=service), patch("infra.modal.service_runtime.subprocess.Popen") as spawn, \
                 patch("infra.modal.service_runtime.threading.Thread"), \
                 patch("infra.modal.service_runtime.socket.create_connection") as connect, \
                 patch("infra.modal.service_runtime.Path.write_text"), \
                 patch("infra.modal.service_runtime.subprocess.run") as migrate:
                spawn.return_value.poll.return_value = None
                self.runtime().start("https://synthetic.example.test", services=(service,), check_migrations=False,
                                     extra_env={"WORKER_HEALTH_PORT": "8001"})
                self.assertEqual(spawn.call_count, 1)
                self.assertEqual(spawn.call_args.kwargs["cwd"], f"/app/apps/{service}")
                self.assertEqual([call.args[0][1] for call in connect.call_args_list], ports)
                migrate.assert_not_called()

    def boot(self, status_exit):
        env = {"DATABASE_URL": "postgres://synthetic@localhost/queries",
               "REALTIME_DATABASE_URL": "postgres://synthetic@localhost/session"}
        with patch.dict("os.environ", env), \
             patch("infra.modal.service_runtime.subprocess.run",
                   return_value=subprocess.CompletedProcess([], status_exit)) as run, \
             patch("infra.modal.service_runtime.subprocess.Popen") as spawn, \
             patch("infra.modal.service_runtime.threading.Thread"), \
             patch("infra.modal.service_runtime.socket.create_connection"), \
             patch("infra.modal.service_runtime.Path.write_text"), \
             patch("builtins.print") as printed:
            spawn.return_value.poll.return_value = None
            try:
                self.runtime().start("https://synthetic.example.test")
                error = None
            except RuntimeError as raised:
                error = raised
        return run, spawn, printed, error

    def test_boot_only_reads_migration_status_and_never_writes_the_schema(self):
        run, spawn, _, error = self.boot(0)
        self.assertIsNone(error)
        self.assertEqual([call.args[0] for call in run.call_args_list],
                         [["node_modules/.bin/prisma", "migrate", "status"]])
        self.assertEqual(run.call_args.kwargs["env"]["DATABASE_URL"], "postgres://synthetic@localhost/session")
        self.assertEqual(spawn.call_count, 2)

    def test_api_and_worker_share_a_private_container_local_sdk_runtime(self):
        _, spawn, _, error = self.boot(0)
        self.assertIsNone(error)
        paths = [call.kwargs["env"]["XDG_RUNTIME_DIR"] for call in spawn.call_args_list]
        self.assertEqual(len(paths), 2)
        self.assertEqual(paths[0], paths[1])
        for call in spawn.call_args_list:
            self.assertEqual(call.kwargs["env"]["PI_DEFAULT_PROVIDER"], "anthropic")
            self.assertEqual(call.kwargs["env"]["PI_DEFAULT_MODEL"], "claude-sonnet-5-5")
        self.assertFalse(paths[0].startswith("/data/"))

    def test_pending_or_failed_migrations_fail_boot_before_any_child_starts(self):
        run, spawn, printed, error = self.boot(1)
        self.assertRegex(str(error), "pending or failed")
        self.assertNotIn("deploy", [arg for call in run.call_args_list for arg in call.args[0]])
        spawn.assert_not_called()
        self.assertTrue(any("migrate.py" in " ".join(map(str, call.args)) for call in printed.call_args_list))

    def release(self, ledger, deploy_exit=0, activate=False):
        calls = []

        def fake_run(command, **kwargs):
            calls.append((command, kwargs))
            if command[0] == "node":
                return subprocess.CompletedProcess(command, *ledger)
            return subprocess.CompletedProcess(command, deploy_exit)

        env = {"DATABASE_URL": "postgres://synthetic@localhost/queries",
               "REALTIME_DATABASE_URL": "postgres://synthetic@localhost/session"}
        if activate:
            env["ACTOR_DATABASE_URL"] = "postgres://rakazo_actor@localhost/queries"
        with patch("infra.modal.service_runtime.subprocess.run", side_effect=fake_run):
            try:
                outcome = service_runtime.release_migrate(Path("/synthetic"), "production", env, activate_actor_policies=activate)
            except RuntimeError as error:
                outcome = error
        return outcome, calls

    def test_release_step_applies_migrations_once_without_a_short_timeout(self):
        outcome, calls = self.release((0, "[]\n", ""))
        self.assertEqual(outcome["failed"], [])
        self.assertEqual(outcome["exit_code"], 0)
        ledger, deploy = calls
        self.assertIn("begin read only", ledger[0][-1])
        self.assertEqual(deploy[0], ["node_modules/.bin/prisma", "migrate", "deploy"])
        self.assertNotIn("timeout", deploy[1])
        self.assertEqual(deploy[1]["cwd"], Path("/synthetic/packages/db"))
        # Session connection, unchanged: the pooler drops startup `options`, so a long migration
        # lifts its own statement_timeout with `SET statement_timeout = 0;` (infra/modal/README.md).
        for _, kwargs in calls:
            self.assertEqual(kwargs["env"]["DATABASE_URL"], "postgres://synthetic@localhost/session")

    def test_actor_cutover_only_activates_policies_after_successful_migration(self):
        passed, calls = self.release((0, "[]\n", ""), activate=True)
        self.assertEqual(passed["exit_code"], 0)
        self.assertEqual(calls[-1][0], ["../../node_modules/.bin/tsx", "prisma/rls/activate.ts"])
        failed, calls = self.release((0, "[]\n", ""), deploy_exit=1, activate=True)
        self.assertEqual(failed["exit_code"], 1)
        self.assertEqual(len(calls), 2)

    def test_release_step_refuses_while_a_failed_migration_is_present(self):
        outcome, calls = self.release((0, '["20261129213000_person_assessments"]\n', ""))
        self.assertEqual(outcome["failed"], ["20261129213000_person_assessments"])
        self.assertEqual(len(calls), 1)
        self.assertFalse(any("resolve" in command or "deploy" in command for command, _ in calls))

    def test_release_step_never_migrates_when_the_ledger_cannot_be_read(self):
        outcome, calls = self.release((1, "", "private"))
        self.assertIsInstance(outcome, RuntimeError)
        self.assertNotIn("private", str(outcome))
        self.assertEqual(len(calls), 1)

    def test_reaps_all_processes_before_committing_legacy_volume(self):
        events=[]
        process=SimpleNamespace(pid=123, poll=lambda:0, wait=lambda **kwargs:events.append("reaped"))
        runtime=self.runtime();runtime.stopping=Mock();runtime.processes=[process]
        runtime.peer_runtime=Mock()
        runtime.commit_volume=lambda:events.append("committed")
        runtime.stop()
        self.assertEqual(events[-1], "committed")
        self.assertTrue(all(event == "reaped" for event in events[:-1]))
        self.assertGreaterEqual(len(events), 2)
