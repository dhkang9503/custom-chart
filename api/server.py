"""Gate synchronizer and opt-in order confirmations behind the chart proxy."""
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

from aiohttp import ClientError, ClientSession, ClientTimeout, web

from gate import Gate, GateError
from ledger import Ledger
from tickets import Tickets, Blocked

EVENTS = "/api/exchange/events"
RESOURCES = ("desk", "health", "account", "positions", "orders", "fills", "history", "snapshot")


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
        if source in ("server.py", "gate.py", "ledger.py"):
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


def setup_status(config):
    # Only the protocol version and status flags reach paired browsers. No credentials in responses.
    secret = config.get("TRADE_SECRET")
    return (secret if isinstance(secret, str) and len(secret) >= 32 and secret != config["PROXY_SECRET"] else None,
            config.get("TRADING_ENABLED") == "1")


def order_config(config):
    # Legacy TRADING_ENABLED alone must never restore the retired order routes.
    secret, enabled = setup_status(config)
    if not secret or not enabled:
        return None
    key, signing = config.get("GATE_TRADE_KEY"), config.get("GATE_TRADE_SECRET")
    if key is None and signing is None:
        key, signing = config["GATE_API_KEY"], config["GATE_API_SECRET"]
    if key and signing and secret not in (signing, config["GATE_API_SECRET"]):
        return key, signing, secret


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
    return config["GATE_API_KEY"], config["GATE_API_SECRET"], config["PROXY_SECRET"], origin, order_config(config), setup_status(config)


class Service:
    def __init__(self, ledger, secret, origin, credentials=None, setup=None):
        self.setup = setup
        self.tickets = Tickets(ledger.db, credentials)
        self.ledger = ledger
        self.secret = secret
        self.origin = origin
        self.nonces = {}
        self.healthy = False
        self.public_market = None
        self.gate = None
        self.wake = asyncio.Event()
        self.lock = asyncio.Lock()

    async def read_snapshot(self):
        since = (self.ledger.snapshot or {}).get("syncedAt", 0) // 1000
        data = await self.gate.read(since, int(time.time()))
        inactive = await self.tickets.recover_missing(self.gate, data[0], data[3])
        self.ledger.commit(*data)
        self.tickets.reconcile(data[0], data[1], data[3], inactive)
        self.healthy = True
        return self.ledger.snapshot

    async def refresh(self):
        await self.read_snapshot()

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
                backoff = min(60, backoff * 2)
                continue
            # Listen immediately for fills, including while transitioning from idle.
            try:
                await asyncio.wait_for(self.wake.wait(), 5)
            except asyncio.TimeoutError:
                pass
            # Coalesce bursts from order, trade and position channels.
            interval = 2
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

    def authenticated(self, req, payload=""):
        secret = self.secret
        if req.method == "POST" and req.raw_path == "/v1/ticket" and self.tickets.credentials:
            secret = self.tickets.credentials[2]
        elif req.method != "GET":
            return False
        stamp, nonce, mac = (req.headers.get("X-Chart-" + k, "") for k in ("Time","Nonce","Signature"))
        now = int(time.time())
        if not (re.fullmatch("[0-9]{10}", stamp) and abs(now - int(stamp)) <= 60 and
                re.fullmatch("[a-f0-9]{32}", nonce) and re.fullmatch("[a-f0-9]{64}", mac)):
            return False
        wanted = signature(secret, stamp, nonce, req.method, req.raw_path, payload)
        if not hmac.compare_digest(mac, wanted) or nonce in self.nonces:
            return False
        self.nonces = {n: t for n, t in self.nonces.items() if t >= now - 60}
        self.nonces[nonce] = int(stamp)
        return True

    async def paper_market(self, req):
        """Internal GET only. Never forward incoming headers or user-supplied URLs."""
        def reply(body, status=200):
            return web.json_response(body, status=status, headers={"Cache-Control": "private, no-store"})

        if not self.authenticated(req):
            return reply({"error": "denied"}, 403)
        q = req.query
        kind = q.get("kind")
        keys = set(q) - {"kind"}
        if (len(q) != len(set(q)) or kind not in ("klines", "aggTrades") or
                not all(re.fullmatch(r"[0-9]{1,16}", q[k]) for k in keys)):
            return reply({"error": "unsupported"}, 400)
        if keys == {"startTime", "endTime"}:
            span = int(q["endTime"])-int(q["startTime"])
            if not 0 <= span <= (60_000 if kind == "aggTrades" else 499*60_000):
                return reply({"error": "range"}, 400)
        elif kind != "aggTrades" or keys != {"fromId"}:
            return reply({"error": "unsupported"}, 400)
        params = {k: q[k] for k in keys}
        params["symbol"] = "BTCUSDT"
        if kind == "klines":
            params.update(interval="1m", limit="499")
        else:
            params["limit"] = "1000"
        try:
            async with self.public_market.get("https://fapi.binance.com/fapi/v1/" + kind,
                                              params=params, allow_redirects=False) as upstream:
                if upstream.status == 200:
                    rows = await upstream.json()
                    if isinstance(rows, list):
                        return reply(rows)
        except (ClientError, asyncio.TimeoutError, ValueError):
            pass
        return reply({"error": "feed"}, 502)

    async def trade(self, req):
        def reply(data, status=200):
            return web.json_response(data, status=status, headers={"Cache-Control": "private, no-store"})
        try:
            payload = (await req.read()).decode("utf-8")
            if not self.authenticated(req, payload) or req.content_type != "application/json":
                return reply({"error": "denied"}, 403)
            data = json.loads(payload)
            if not isinstance(data, dict):
                return reply({"error": "invalid"}, 400)
        except (UnicodeError, ValueError):
            return reply({"error": "invalid"}, 400)
        async with self.lock:
            last = (self.ledger.snapshot or {}).get("syncedAt", 0)
            if not self.healthy or not 0 <= time.time()*1000 - last < 45000:
                return reply({"error": "stale"}, 409)
            try:
                result = await self.tickets.execute(data, self.gate.uid)
                return reply(result)
            except Blocked as error:
                return reply({"error": str(error)}, 409)
            except GateError as error:
                return reply({"error": "rejected", "label": error.label}, 409)
            except Exception:
                # Never log request bodies, credentials, or retry a write after a timeout.
                return reply({"error": "unknown"}, 502)
            finally:
                self.wake.set()

    async def read(self, req):
        def reply(data, status=200):
            return web.json_response(data, status=status, headers={"Cache-Control": "private, no-store"})
        now = int(time.time() * 1000)
        snap = self.ledger.snapshot
        last = snap["syncedAt"] if snap else None
        fresh = bool(self.healthy and last and 0 <= now - last < 45000)
        if req.path == "/readyz":
            # Bind the rollout check to the running process, not just its release files.
            routes = tuple(req.app.router.routes())
            read_only = bool(routes) and all(r.method == "GET" for r in routes)
            writes = [r for r in routes if r.method != "GET"]
            guarded = bool(self.tickets.client and len(writes) == 1 and writes[0].method == "POST"
                           and writes[0].resource.canonical == "/v1/ticket" and writes[0].handler == self.trade)
            ready = fresh and (read_only or guarded)
            # A different listener, including an old read-only process, must not
            # be able to satisfy the rollout check for this service.
            version = {}
            if self.setup and fresh:
                version = {"deskVersion": 2, "pid": os.getpid(), "quote": bool(snap.get("gatePrice"))}
            return reply({"ready": ready, "readOnly": read_only, **version, **({"tradeGuarded": True} if guarded else {})},
                         200 if ready else 503)
        if not self.authenticated(req):
            return reply({"error": "denied"}, 403)
        if req.query_string not in ("", "symbol=BTCUSDT"):
            return reply({"error": "unsupported"}, 400)
        name = req.path.split("/")[-1]
        info = {"exchange": "gate", "symbol": "BTCUSDT", "syncedAt": last, "fresh": fresh,
                "streaming": bool(self.gate and self.gate.streaming),
                "eventsPending": bool(self.ledger.pending()), "readOnly": not self.tickets.client,
                "orderEnabled": bool(self.tickets.client)}
        if name == "health":
            return reply(info)
        if not fresh:
            return reply({**info, "error": "stale"}, 503)
        if name in ("snapshot", "desk"):
            if self.setup:
                key, enabled = self.setup
                stamp, nonce = (req.headers["X-Chart-" + k] for k in ("Time", "Nonce"))
                proof = req.headers.get("X-Chart-Proof", "")
                paired = bool(key and re.fullmatch("[a-f0-9]{64}", proof) and hmac.compare_digest(
                    signature(key, stamp, nonce, "GET", req.raw_path), proof))
                info["orderSetup"] = {"server": bool(key), "paired": paired,
                                      "enabled": enabled, "version": 2}
                info["orderEnabled"] = info["orderEnabled"] and paired
            return reply({**snap, **info, "chartTickets": self.tickets.view(snap),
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
    app.router.add_get("/v1/paper-market", service.paper_market, allow_head=False)
    for name in RESOURCES:
        app.router.add_get("/v1/" + name, service.read, allow_head=False)

    if service.tickets.credentials:
        app.router.add_post("/v1/ticket", service.trade)

    async def run(_app):
        async with (ClientSession(timeout=ClientTimeout(total=10)) as session,
                    ClientSession(timeout=ClientTimeout(total=4)) as public):
            service.public_market = public
            service.gate = Gate(session, *keys)
            service.tickets.connect(session)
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
    key, secret, proxy, chart, credentials, setup = settings()
    state = Path.home() / ".local/state/chart-api"
    state.mkdir(parents=True, exist_ok=True)
    ledger = Ledger(state / (hashlib.sha256(key.encode()).hexdigest() + ".sqlite"))
    web.run_app(application(Service(ledger, proxy, chart, credentials, setup), (key, secret)),
                host="127.0.0.1", port=8789, access_log=None)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        logging.error("Startup failed (%s)", report_failure(exc))
        raise SystemExit(1) from None
