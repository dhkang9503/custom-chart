"""Local-only HTTP service behind an HTTPS reverse proxy. No trading endpoints."""
import asyncio
import hashlib
import hmac
import json
import logging
import os
import re
import secrets
import subprocess
import time
from pathlib import Path
from urllib.parse import urlsplit

from aiohttp import ClientSession, ClientTimeout, web

from gate import Gate
from ledger import Ledger

EVENTS = "/api/exchange/events"
RESOURCES = ("health", "account", "positions", "orders", "fills", "history", "snapshot")


def signature(secret, stamp, nonce, method, path, payload=""):
    message = f"{stamp}\n{nonce}\n{method}\n{path}\n{payload}"
    return hmac.new(secret.encode(), message.encode(), hashlib.sha256).hexdigest()


def settings():
    config = dict(os.environ)
    if config.get("GATE_SECRET_ID"):
        data = subprocess.check_output([
            "aws", "secretsmanager", "get-secret-value", "--secret-id", config["GATE_SECRET_ID"],
            "--query", "SecretString", "--output", "text", "--no-cli-pager",
        ], timeout=20)
        config.update(json.loads(data))
    origin = config["CHART_ORIGIN"].rstrip("/")
    url = urlsplit(origin)
    if url.scheme != "https" or not url.hostname or url.username or url.path or url.query or url.fragment:
        raise ValueError("Expected HTTPS chart origin")
    if len(config["PROXY_SECRET"]) < 32 or not config["GATE_API_KEY"] or not config["GATE_API_SECRET"]:
        raise ValueError("Incomplete credentials")
    return config["GATE_API_KEY"], config["GATE_API_SECRET"], config["PROXY_SECRET"], origin


class Service:
    def __init__(self, ledger, secret, origin):
        self.ledger = ledger
        self.secret = secret
        self.origin = origin
        self.nonces = {}
        self.healthy = False
        self.gate = None
        self.wake = asyncio.Event()

    async def synchronize(self):
        backoff = 2
        while True:
            self.wake.clear()
            try:
                since = (self.ledger.snapshot or {}).get("syncedAt", 0) // 1000
                data = await self.gate.read(since, int(time.time()))
                self.ledger.commit(*data)
                self.healthy = True
                backoff = 2
            except Exception as e:
                self.healthy = False
                reason = str(e) if type(e) is RuntimeError and re.fullmatch(r"Gate HTTP \d+", str(e)) else type(e).__name__
                logging.warning("Exchange sync failed (%s)", reason)
                await asyncio.sleep(backoff)
                backoff = min(60, backoff * 2)
                continue
            await asyncio.sleep(2)
            try:
                await asyncio.wait_for(self.wake.wait(), 13)
            except asyncio.TimeoutError:
                pass

    async def send(self, session, batch):
        stamp, nonce = str(int(time.time())), secrets.token_hex(16)
        body = json.dumps({"events": batch}, separators=(",", ":"))
        headers = {
            "Content-Type": "application/json", "X-Chart-Time": stamp, "X-Chart-Nonce": nonce,
            "X-Chart-Signature": signature(self.secret, stamp, nonce, "POST", EVENTS, body),
        }
        async with session.post(self.origin + EVENTS, data=body, headers=headers,
                                allow_redirects=False) as res:
            if res.status != 200 or (await res.json()).get("accepted") != len(batch):
                raise RuntimeError("Webhook not accepted")
            self.ledger.acknowledge(batch)

    async def deliver(self, session):
        delay = 2
        while True:
            try:
                batch = self.ledger.pending()
                if batch:
                    await self.send(session, batch)
                delay = 2
                await asyncio.sleep(0.2 if batch else 2)
            except Exception as exc:
                logging.warning("Chart notification pending (%s)", type(exc).__name__)
                await asyncio.sleep(delay)
                delay = min(120, delay * 2)

    def authenticated(self, req):
        stamp, nonce, mac = (req.headers.get("X-Chart-" + k, "") for k in ("Time","Nonce","Signature"))
        now = int(time.time())
        if not (re.fullmatch("[0-9]{10}", stamp) and abs(now - int(stamp)) <= 60 and
                re.fullmatch("[a-f0-9]{32}", nonce) and re.fullmatch("[a-f0-9]{64}", mac)):
            return False
        wanted = signature(self.secret, stamp, nonce, req.method, req.raw_path)
        if not hmac.compare_digest(mac, wanted) or nonce in self.nonces:
            return False
        self.nonces = {n: t for n, t in self.nonces.items() if t >= now - 60}
        self.nonces[nonce] = int(stamp)
        return True

    async def read(self, req):
        def reply(data, status=200):
            return web.json_response(data, status=status, headers={"Cache-Control": "private, no-store"})
        now = int(time.time() * 1000)
        snap = self.ledger.snapshot
        last = snap["syncedAt"] if snap else None
        fresh = bool(self.healthy and last and 0 <= now - last < 45000)
        if req.path == "/readyz":
            return reply({"ready": fresh}, 200 if fresh else 503)
        if not self.authenticated(req):
            return reply({"error": "denied"}, 403)
        if req.query_string not in ("", "symbol=BTCUSDT"):
            return reply({"error": "unsupported"}, 400)
        name = req.path.split("/")[-1]
        info = {"exchange": "gate", "symbol": "BTCUSDT", "syncedAt": last, "fresh": fresh,
                "streaming": bool(self.gate and self.gate.streaming),
                "eventsPending": bool(self.ledger.pending())}
        if name == "health":
            return reply(info)
        if not fresh:
            return reply({**info, "error": "stale"}, 503)
        if name == "snapshot":
            return reply({**snap, **info, "fills": self.ledger.recent("fills", 100),
                          "history": self.ledger.recent("history", 20)})
        if name in ("fills", "history"):
            value = self.ledger.recent(name, 500)
        elif name == "positions":
            value = [snap["position"]] if snap["position"] else []
        else:
            value = snap[name]
        return reply({**info, name: value})


def application(service, keys=None):
    app = web.Application(client_max_size=1024)
    app.router.add_get("/readyz", service.read, allow_head=False)
    for name in RESOURCES:
        app.router.add_get("/v1/" + name, service.read, allow_head=False)

    async def run(_app):
        async with ClientSession(timeout=ClientTimeout(total=10)) as session:
            service.gate = Gate(session, *keys)
            tasks = [asyncio.create_task(job) for job in (
                service.synchronize(), service.gate.watch(service.wake), service.deliver(session))]
            try:
                yield
            finally:
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
                service.ledger.db.close()
    if keys:
        app.cleanup_ctx.append(run)
    return app


if __name__ == "__main__":
    os.umask(0o077)
    key, secret, proxy, chart = settings()
    state = Path.home() / ".local/state/chart-api"
    state.mkdir(parents=True, exist_ok=True)
    ledger = Ledger(state / (hashlib.sha256(key.encode()).hexdigest() + ".sqlite"))
    web.run_app(application(Service(ledger, proxy, chart), (key, secret)),
                host="127.0.0.1", port=8789, access_log=None)
