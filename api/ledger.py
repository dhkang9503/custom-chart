"""Persist the REST cursor, normalized history and retryable notifications together."""
import hashlib
import json
import sqlite3


def event_id(kind, key):
    return hashlib.sha256(f"{kind}:{key}".encode()).hexdigest()


class Ledger:
    def __init__(self, path):
        self.db = sqlite3.connect(path)
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS current (id INTEGER PRIMARY KEY, data TEXT);
            CREATE TABLE IF NOT EXISTS journal (
                category TEXT, id TEXT, at INTEGER, data TEXT, PRIMARY KEY(category,id)
            );
            CREATE INDEX IF NOT EXISTS recent ON journal(category,at);
            CREATE TABLE IF NOT EXISTS notifications (
                id TEXT PRIMARY KEY, at INTEGER, data TEXT, sent INTEGER DEFAULT 0
            );
        """)
        row = self.db.execute("SELECT data FROM current WHERE id=1").fetchone()
        self.snapshot = json.loads(row[0]) if row else None

    def recent(self, category, limit):
        rows = self.db.execute(
            "SELECT data FROM journal WHERE category=? ORDER BY at DESC,id DESC LIMIT ?",
            (category, limit))
        return [json.loads(r[0]) for r in rows]

    def commit(self, snap, fills, history, completed):
        now = snap["syncedAt"]
        old = self.snapshot or {}
        prior = {o["id"]: o for o in old.get("orders", [])}
        current = {o["id"]: o for o in snap["orders"]}
        if len(current) != len(snap["orders"]):
            raise ValueError("Duplicate open order, retry pagination")

        def emit(kind, key, at):
            if at < now - 8 * 86400000:
                return
            uid = event_id(kind, key)
            # Events announce changes, never carry account keys or balances.
            data = {"id": uid, "type": kind, "at": at}
            self.db.execute("INSERT OR IGNORE INTO notifications(id,at,data) VALUES(?,?,?)",
                            (uid, at, json.dumps(data)))

        with self.db:
            for category, rows in [("fills", fills), ("history", history), ("completed", completed)]:
                for item in rows:
                    self.db.execute("INSERT OR REPLACE INTO journal VALUES(?,?,?,?)",
                                    (category, item["id"], item["at"], json.dumps(item)))
            for key, order in current.items():
                if key not in prior:
                    emit("ORDER_CREATED", key, order["at"])
                if order["filledQuantity"] > 0:
                    emit("PARTIALLY_FILLED", f'{key}:{order["filledQuantity"]}', now)
            # Disappearing from the book alone is not evidence of a fill.
            for order in completed:
                emit("ORDER_CREATED", order["id"], order["created"])
                if order["result"] not in ("cancelled", "filled"):
                    continue
                kind = "ORDER_CANCELLED" if order["result"] == "cancelled" else "FILLED"
                emit(kind, order["id"], order["at"])
            for close in history:
                emit("POSITION_CLOSED", close["id"], close["at"])
            pos, prev = snap["position"], old.get("position")
            if pos and (not prev or any(pos[k] != prev[k] for k in ("side","quantity","entryPrice"))):
                emit("POSITION_UPDATED", str(now), now)
            self.db.execute("INSERT OR REPLACE INTO current VALUES(1,?)", (json.dumps(snap),))
            self.db.execute("DELETE FROM journal WHERE at < ?", (now - 90 * 86400000,))
            self.db.execute("DELETE FROM notifications WHERE at < ?", (now - 8 * 86400000,))
        self.snapshot = snap

    def pending(self):
        rows = self.db.execute("SELECT data FROM notifications WHERE sent=0 ORDER BY at LIMIT 32")
        return [json.loads(r[0]) for r in rows]

    def acknowledge(self, batch):
        with self.db:
            self.db.executemany("UPDATE notifications SET sent=1 WHERE id=?",
                                [(e["id"],) for e in batch])
