"""Exercise the panel HTTP contract and two already-running TypeScript router handles against the same SQLite files."""
from contextlib import ExitStack
from http.server import HTTPServer
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
from urllib.request import Request, urlopen

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE.parent))
import project_service as service
import repository_state


@unittest.skipUnless(shutil.which("node") and (ROOT / "node_modules/zod").exists(), "requires the application's Node dependencies")
class SharedPanelContract(unittest.TestCase):
    def test_adding_third_project_by_http_reaches_live_router_and_preserves_old_topics(self):
        chat = {"chatId": "oc_shared", "chatName": "SuperAgent 多项目群"}
        tft, sdk, third = ["example-org/" + n for n in ("tftagent", "agentarts-sdk-python", "superagent-playground")]
        people = ["ou_person"]
        with tempfile.TemporaryDirectory() as tmp, ExitStack() as stack:
            directory = Path(tmp)
            registry = service.Registry(directory / "registry.sqlite")
            manifest = {**chat, "since": "2025-01-01T00:00:00Z", "intentSince": "2025-01-01T00:00:00Z", "projects": [
                {"repository": tft, "allowedUsers": people, "intent": {"description": "游戏英雄统计", "signals": ["英雄前四率"]}},
                {"repository": sdk, "allowedUsers": people, "intent": {"description": "运行时 SDK", "signals": ["AgentArtsRuntimeApp"]}},
            ]}
            manifest_path, routing_db = directory / "manifest.json", directory / "feishu-routing.sqlite"
            manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
            for rid, slug in enumerate((tft,sdk), 1):
                registry.register(slug, rid, {"chatId": "oc_dev" + str(rid), "chatName": "Dev " + str(rid)})
            template = directory / "primary"
            stack.enter_context(patch.object(service, "ROUTING_CONFIG", str(manifest_path)))
            stack.enter_context(patch.object(repository_state, "ROUTING_DB", str(routing_db)))
            stack.enter_context(patch.object(service, "list_chats", return_value=[chat]))
            stack.enter_context(patch.object(service.switch, "inspect_repository", return_value=(third,3)))
            stack.enter_context(patch.object(service.switch, "locations", return_value=(directory / "fresh", directory / "repo", directory / "work")))
            stack.enter_context(patch.object(service, "project_people", return_value=[{"id":"ou_person","name":"测试用户"}]))
            stack.enter_context(patch.object(service, "snapshot_config", return_value=(b"", template)))
            server = HTTPServer(("127.0.0.1", 0), service.Handler)
            server.controller = service.Controller(registry, None)
            threading.Thread(target=server.serve_forever, daemon=True).start()
            stack.callback(server.server_close)
            stack.callback(server.shutdown)
            proc = subprocess.Popen(["node", "--experimental-transform-types", str(HERE / "shared_panel_driver.mjs")],
                env={**os.environ, "DSH_SUPERAGENT_FEISHU_ROUTING_CONFIG": str(manifest_path), "DSH_SUPERAGENT_FEISHU_ROUTING_DB": str(routing_db),
                     "DSH_SUPERAGENT_PROJECT_REGISTRY": str(registry.path)}, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                stderr=subprocess.PIPE, text=True, encoding="utf-8")
            stack.enter_context(proc)
            stack.callback(lambda: proc.kill() if proc.poll() is None else None)
            line = proc.stdout.readline()
            self.assertTrue(line, proc.stderr.read() if not line else "")
            self.assertEqual(json.loads(line), {tft:[["om_tft","om_tft"]], sdk:[["om_sdk","om_sdk"]],third:[]})
            base = f"http://127.0.0.1:{server.server_port}"
            profile = {"chatId": chat["chatId"], "description": "飞书派单演示", "signals": ["派单演示"], "allowedUsers": people}
            request = {"repository": third, "chatId": None, "revision": None, "shared": profile}
            with urlopen(Request(base + "/projects/configure", data=json.dumps(request).encode(), headers={"Content-Type":"application/json"}), timeout=8) as response:
                saved = json.load(response)["project"]
            self.assertIsNone(saved["chatId"])
            self.assertEqual(saved["shared"]["status"], "pending")
            out, err = proc.communicate("verify\n", timeout=25)
            self.assertEqual(proc.returncode, 0, err)
            self.assertEqual(json.loads(out), {tft:[["om_tft","om_tft"],["om_old","om_tft"]],
                sdk:[["om_sdk","om_sdk"]], third:[["om_play","om_play"],["om_follow","om_play"]]})
            with urlopen(base + "/projects/3/receipts", timeout=8) as response:
                receipts = json.load(response)["receipts"]
            self.assertEqual([r["messageId"] for r in receipts], ["om_follow","om_play"])
            self.assertTrue(all(r["status"] == "pending" for r in receipts))
