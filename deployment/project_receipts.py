"""Recent shared deliveries, correlated only with the addressed project's own tickets."""
from contextlib import closing
from pathlib import Path
import sqlite3

import repository_state
import switch_repository as switch


def recent_receipts(project, chat_id):
    routing = repository_state.ROUTING_DB
    if not chat_id or not routing:
        return []
    path = Path(routing)
    if not path.is_absolute() or not path.is_file():
        raise ValueError("共享群投递记录暂不可用。")
    slug = project["repository"]
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
        db.row_factory = sqlite3.Row
        db.execute("BEGIN")
        columns = {r["name"] for r in db.execute("PRAGMA table_info(feishu_message)")}
        if not columns:
            return []
        rejection = "m.rejection" if "rejection" in columns else "NULL"
        rows = db.execute(f"""SELECT m.messageId,m.rootId,m.triggerId,m.payload IS NOT NULL AS pending,
                {rejection} AS rejection,substr(json_extract(m.payload,'$.text'),1,120) AS preview
            FROM feishu_topic t CROSS JOIN feishu_message m ON m.chatId=t.chatId AND m.rootId=t.rootId
            WHERE t.chatId=? AND t.repository=? COLLATE NOCASE ORDER BY m.seq DESC LIMIT 8""",
                          (chat_id, slug)).fetchall()

    receipts = [dict(messageId=r["messageId"], rejection=r["rejection"], ticketId=None, text=r["preview"],
                     status="rejected" if r["rejection"] else "pending" if r["pending"] else "processed") for r in rows]
    state = switch.locations(slug, int(project["repositoryId"]))[0]
    if not rows or not (state / repository_state.DB).exists():
        return receipts
    with repository_state._read_db(state) as db:
        if repository_state._settings(db)["sources"]["github"]["config"]["repository"].casefold() != slug.casefold():
            raise ValueError("工单库与所选仓库不符。")
        tables = {r[0] for r in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
        if not {"trigger", "thread", "ticket"}.issubset(tables):
            return receipts
        for row, receipt in zip(rows, receipts):
            if receipt["status"] != "processed":
                continue
            # Use the same source/message/root evidence as the router. A rejected or unseen reply
            # must never inherit a ticket link just because another message in the topic has one.
            found = db.execute("""SELECT substr(json_extract(e.value,'$.text'),1,120),tk.id
                FROM trigger e LEFT JOIN thread th ON th.key=?
                LEFT JOIN ticket tk ON tk.id=json_extract(th.value,'$.topicTicketId')
                WHERE e.id=? AND json_extract(e.value,'$.source')='feishu'
                  AND json_extract(e.value,'$.meta.chatId')=? AND json_extract(e.value,'$.meta.messageId')=?
                  AND json_extract(e.value,'$.meta.sharedFeishuRoot')=?""",
                               (f"feishu:{chat_id}:{row['rootId']}", row["triggerId"], chat_id, row["messageId"], row["rootId"])).fetchone()
            if found:
                receipt["text"], receipt["ticketId"] = found
    return receipts
