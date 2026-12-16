"""Local-only HTTP service behind an HTTPS reverse proxy. Writes are opt-in and use a separate signing key."""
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
import traceback
from pathlib import Path
from urllib.parse import urlsplit

from aiohttp import ClientSession, ClientTimeout, web

from gate import Gate, GateError
from ledger import Ledger
from trading import Trading
from sizing import Refused, require

EVENTS = "/api/exchange/events"
RESOURCES = ("health", "account", "positions", "orders", "fills", "history", "snapshot")


def failure_code(error):
    """Only fixed categories and source line numbers may reach a public build log."""
    if isinstance(error, GateError):
        return f"gate {error.route} {error.status} {error.label}"
    if isinstance(error, KeyError) and error.args and error.args[0] in (
            "CHART_ORIGIN", "GATE_API_KEY", "GATE_API_SECRET", "PROXY_SECRET"):
        return "missing " + error.args[0]
    category = type(error).__name__
    if category not in ("KeyError", "ValueError", "TypeError", "AttributeError", "IndexError",
                        "InvalidOperation", "FileNotFoundError", "CalledProcessError", "TimeoutExpired",
                        "ClientConnectorError", "TimeoutError", "ContentTypeError", "JSONDecodeError",
                        "PermissionError", "OperationalError", "OSError"):
        category = "other"
    locations = []
    for frame, line in traceback.walk_tb(error.__traceback__):
        source = Path(frame.f_code.co_filename).name
        if source in ("server.py", "gate.py", "ledger.py", "trading.py"):
            locations.append(f"{source}:{line}")
    return " ".join([category, *locations[-3:]])


def report_failure(error):
    code = failure_code(error)
    # The deploy script creates a private marker for this release only.
    marker = Path(__file__).with_name(".readiness")
    try:
        if marker.is_file():
            marker.write_text(code + "\n")
    except OSError:
        pass
    return code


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
    write = config.get("TRADE_SECRET") if config.get("TRADING_ENABLED") == "1" else None
    if write is not None and (len(write) < 32 or write == config["PROXY_SECRET"]):
        raise ValueError("Invalid trading secret")
    return config["GATE_API_KEY"], config["GATE_API_SECRET"], config["PROXY_SECRET"], origin, write


class Service:
    def __init__(self, ledger, secret, origin, write=None):
        self.ledger = ledger
        self.secret = secret
        self.origin = origin
        self.nonces = {}
        self.healthy = False
        self.gate = None
        self.wake = asyncio.Event()
        self.lock = asyncio.Lock()
        self.write = write
        self.trading = Trading(self)

    async def read_snapshot(self):
        since = (self.ledger.snapshot or {}).get("syncedAt", 0) // 1000
        data = await self.gate.read(since, int(time.time()))
        self.ledger.commit(*data)
        self.healthy = True
        return self.ledger.snapshot

    async def refresh(self):
        await self.read_snapshot()
        # Keep protecting an in-flight run even if new commands have been disabled.
        await self.trading.reconcile()

    async def synchronize(self):
        backoff = 2
        while True:
            self.wake.clear()
            started = time.monotonic()
            try:
                async with self.lock:
                    await self.refresh()
                backoff = 2
            except Exception as e:
                self.healthy = False
                logging.warning("Exchange sync failed (%s)", report_failure(e))
                await asyncio.sleep(backoff)
                backoff = min(5 if self.trading.active else 60, backoff * 2)
                continue
            # Listen immediately for fills, including while transitioning from idle.
            try:
                await asyncio.wait_for(self.wake.wait(), 2.5 if self.trading.active else 15)
            except asyncio.TimeoutError:
                pass
            # Coalesce bursts from order, trade and position channels.
            interval = 0.1 if self.trading.active else 2
            await asyncio.sleep(max(0, started + interval - time.monotonic()))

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

    def authenticated(self, req, body=""):
        stamp, nonce, mac = (req.headers.get("X-Chart-" + k, "") for k in ("Time","Nonce","Signature"))
        now = int(time.time())
        if not (re.fullmatch("[0-9]{10}", stamp) and abs(now - int(stamp)) <= 60 and
                re.fullmatch("[a-f0-9]{32}", nonce) and re.fullmatch("[a-f0-9]{64}", mac)):
            return False
        wanted = signature(self.write if body else self.secret, stamp, nonce, req.method, req.raw_path, body)
        if not hmac.compare_digest(mac, wanted) or nonce in self.nonces:
            return False
        self.nonces = {n: t for n, t in self.nonces.items() if t >= now - 60}
        self.nonces[nonce] = int(stamp)
        return True

    async def command(self, req):
        def reply(data, status=200):
            return web.json_response(data, status=status, headers={"Cache-Control": "private, no-store"})
        body = await req.text()
        if not self.write or not body or req.query_string or not self.authenticated(req, body):
            return reply({"error": "denied"}, 403)
        name = req.path.split("/")[-1]
        try:
            args = json.loads(body)
            require(isinstance(args, dict) and re.fullmatch("[a-f0-9]{64}", args["member"]))
            if name != "preview":
                require(re.fullmatch("[a-f0-9]{32}", args["ticket"]))
            async with self.lock:
                if name == "manage":
                    await self.refresh()
                    result = await self.trading.manage(args)
                else:
                    require(self.healthy and time.time()*1000-self.ledger.snapshot["syncedAt"] < 45000,
                            "stale")
                    result = await (self.trading.preview(args) if name == "preview"
                                    else self.trading.execute(args))
            return reply(result)
        except Refused as e:
            return reply({"error": str(e)}, 409)
        except (ValueError, TypeError, KeyError, ArithmeticError):
            return reply({"error": "invalid"}, 400)
        except Exception as e:
            logging.warning("Trading request requires reconciliation (%s)", type(e).__name__)
            return reply({"error": "uncertain"}, 503)
        finally:
            if name != "preview":
                self.wake.set()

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
        if req.path == "/v1/lifecycle":
            ticket = req.query.get("ticket", "")
            if not re.fullmatch("[a-f0-9]{32}", ticket):
                return reply({"error": "invalid"}, 400)
            async with self.lock:
                return reply(self.trading.lifecycle(ticket))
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
            return reply({**snap, **info, "trading": self.trading.summary(), "enabled": bool(self.write),
                          "fills": self.ledger.recent("fills", 100),
                          "history": self.ledger.recent("history", 20)})
        if name in ("fills", "history"):
            value = self.ledger.recent(name, 500)
        elif name == "positions":
            value = [snap["position"]] if snap["position"] else []
        else:
            value = snap[name]
        return reply({**info, name: value})


def application(service, keys=None):
    app = web.Application(client_max_size=4096)
    app.router.add_get("/readyz", service.read, allow_head=False)
    for name in ("preview", "execute", "manage"):
        app.router.add_post("/v1/" + name, service.command)
    for name in (*RESOURCES, "lifecycle"):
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


def main():
    os.umask(0o077)
    key, secret, proxy, chart, write = settings()
    state = Path.home() / ".local/state/chart-api"
    state.mkdir(parents=True, exist_ok=True)
    ledger = Ledger(state / (hashlib.sha256(key.encode()).hexdigest() + ".sqlite"))
    web.run_app(application(Service(ledger, proxy, chart, write), (key, secret)),
                host="127.0.0.1", port=8789, access_log=None)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        logging.error("Startup failed (%s)", report_failure(exc))
        raise SystemExit(1) from None
