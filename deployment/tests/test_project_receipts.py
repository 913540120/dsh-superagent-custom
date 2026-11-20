from contextlib import closing
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import project_receipts as receipts
from test_repository_switch import make_source, ORIGINAL


class ReceiptLookup(unittest.TestCase):
    def test_old_receipts_and_new_refusals_only_link_to_verified_project_tickets(self):
        with tempfile.TemporaryDirectory() as tmp:
            state, routing = Path(tmp) / "project", Path(tmp) / "routes.sqlite"
            make_source(state)
            with closing(sqlite3.connect(state / "orchestrator.sqlite")) as db, db:
                event = {"source": "feishu", "meta": {"chatId": "oc_a", "messageId": "om_a", "sharedFeishuRoot": "om_root"}, "text": "核验"}
                db.execute("INSERT INTO trigger VALUES ('trigger-a', ?, 'now')", (json.dumps(event),))
                db.execute("INSERT INTO thread VALUES ('feishu:oc_a:om_root', ?)", (json.dumps({"topicTicketId": "old-ticket"}),))
            with closing(sqlite3.connect(routing)) as db, db:
                db.executescript("""CREATE TABLE feishu_topic(chatId,rootId,repository);
                    CREATE TABLE feishu_message(seq INTEGER PRIMARY KEY,chatId,messageId,triggerId,rootId,payload);
                    INSERT INTO feishu_message VALUES (1,'oc_a','om_a','trigger-a','om_root',NULL),
                     (2,'oc_a','om_b','trigger-b','om_root',NULL),(3,'oc_a','om_other','trigger-other','other-root',NULL);""")
                db.executemany("INSERT INTO feishu_topic VALUES('oc_a',?,?)", [("om_root", ORIGINAL), ("other-root", "other/repo")])
            project = {"repository": ORIGINAL, "repositoryId": "123"}
            with patch.object(receipts.repository_state, "ROUTING_DB", str(routing)), patch.object(receipts.switch, "locations", return_value=(state, None, None)):
                before = receipts.recent_receipts(project, "oc_a")
                self.assertEqual([r["messageId"] for r in before], ["om_b", "om_a"])
                self.assertIsNone(before[0]["ticketId"])
                self.assertEqual((before[1]["text"], before[1]["ticketId"]), ("核验", "old-ticket"))
                with closing(sqlite3.connect(routing)) as db, db:
                    db.execute("ALTER TABLE feishu_message ADD COLUMN rejection TEXT")
                    db.execute("UPDATE feishu_message SET rejection='project_allowlist' WHERE seq=2")
                    db.execute("INSERT INTO feishu_message VALUES(4,'oc_a','om_late','later','om_root',?,NULL)", (json.dumps({"text": "排队"}),))
                pending, refused, linked = receipts.recent_receipts(project, "oc_a")
                self.assertEqual((pending["status"],pending["text"],pending["ticketId"]), ("pending","排队",None))
                self.assertEqual((refused["status"],refused["rejection"],refused["ticketId"]), ("rejected","project_allowlist",None))
                self.assertEqual(linked, before[1])
                with self.assertRaisesRegex(ValueError,"工单库"):
                    receipts.recent_receipts({**project, "repository": "other/repo"}, "oc_a")
