"""BTC_USDT grid sizing. All arithmetic before display uses decimal contract units."""
from decimal import Decimal, ROUND_HALF_UP

from gate import CONTRACT

D = Decimal
SLIP = D("0.0005")
MARGIN_CAP = D("0.20")


class Refused(Exception):
    """Only fixed, client-safe reasons may be sent to the browser."""


def require(condition, reason="invalid"):
    if not condition:
        raise Refused(reason)


def dec(value):
    n = D(str(value))
    require(n.is_finite() and abs(n) < D("1e15"))
    return n


def positive(value):
    n = dec(value)
    require(n > 0)
    return n


def fmt(n):
    return format(n, "f")


def validate_levels(plan, tick):
    low, high, tp, sl = [positive(plan[k]) for k in ("low", "high", "tp", "sl")]
    require(plan["side"] in ("LONG", "SHORT") and low <= high)
    require((sl < low <= high < tp) if plan["side"] == "LONG" else (tp < low <= high < sl))
    require(all(p % tick == 0 for p in (low, high, tp, sl)), "tick")
    if plan.get("cancel") is not None:
        positive(plan["cancel"])
        require(plan["trigger"] in ("이상", "이하"))
    return low, high, tp, sl


def entry_book(plan, book, *, has_position):
    long = plan["side"] == "LONG"
    current = positive(book["last"])
    edge = positive(book["lowest_ask"] if long else book["highest_bid"])
    sl, tp = positive(plan["sl"]), positive(plan["tp"])
    require(min(current, edge) > sl if long else max(current, edge) < sl, "stopReached")
    # A resting grid has no TP yet. Its pre-fill invalidation price is
    # independent of the exit target. Keep the TP check for a live position
    # or a marketable limit if the last trade and best quote disagree.
    marketable = edge <= positive(plan["high"]) if long else edge >= positive(plan["low"])
    if has_position or marketable:
        require(current < tp if long else current > tp, "targetReached")
    return edge


def quote(plan, settings, contract, raw, account, book):
    require(contract["name"] == CONTRACT and not contract.get("in_delisting")
            and contract.get("status", "trading") == "trading", "contract")
    require(raw["contract"] == CONTRACT and raw.get("mode") == "single"
            and not dec(raw["size"]) and not account.get("in_dual_mode")
            and account.get("position_mode", "single") == "single", "busy")
    mult = positive(contract["quanto_multiplier"])
    tick = positive(contract["order_price_round"])
    minimum = positive(contract["order_size_min"])
    step = minimum if contract.get("enable_decimal") else D(1)
    maximum = positive(contract["order_size_max"])
    low, high, tp, sl = validate_levels(plan, tick)
    long = plan["side"] == "LONG"
    first, last = (high, low) if long else (low, high)
    edge = entry_book(plan, book, has_position=False)
    require(type(plan.get("risk")) in (int, float), "risk")
    risk = dec(plan["risk"])
    require(D("0.1") <= risk <= 5, "risk")
    count, leverage, shape = (settings[k] for k in ("count", "leverage", "shape"))
    require(type(count) is int and 1 <= count <= 100)
    require(type(leverage) is int and positive(contract["leverage_min"]) <= leverage
            <= positive(contract["leverage_max"]), "leverage")
    require(shape in ("flat", "up", "down"))
    prices = [(((first + (last - first) * i / max(1, count-1)) / tick)
               .to_integral_value(rounding=ROUND_HALF_UP) * tick) for i in range(count)]
    require(len(set(prices)) == count, "tick")
    if contract.get("order_price_deviate") and contract.get("mark_price"):
        mark = positive(contract["mark_price"])
        limit = positive(contract["order_price_deviate"])
        require(all(abs(p-mark) <= mark*limit for p in prices), "deviation")
    weights = [(i+1 if shape == "up" else count-i if shape == "down" else 1)
               for i in range(count)]
    equity = dec(account["total"]) + dec(account["unrealised_pnl"])
    available = dec(account["available"])
    risk_limit = equity * risk / 100
    margin_limit = min(equity * MARGIN_CAP, available)
    require(margin_limit > 0, "balance")
    fee = max(SLIP, dec(contract["taker_fee_rate"]), dec(contract["maker_fee_rate"]))
    unit = mult * step
    if dec(raw["leverage"]):
        # A stop beyond the estimated isolated margin buffer is not executable protection.
        maintenance = positive(contract["maintenance_rate"])
        require(all(abs(p-sl) + sl*(maintenance+fee+SLIP) < p/leverage for p in prices), "leverage")

    def cost(p, exit_price):
        return (p + exit_price * (1 + SLIP)) * fee + exit_price * SLIP

    losses = [unit * (abs(p - sl) + cost(p, sl)) for p in prices]
    margins = [unit * (p / leverage + (p + sl) * fee) for p in prices]

    def total(values, lots):
        return sum(x * n for x, n in zip(values, lots))

    scale = min(risk_limit / total(losses, weights), margin_limit / total(margins, weights),
                maximum / (step * max(weights)))
    sizes = [int(scale * w) for w in weights]
    require(min(sizes) * step >= minimum, "minimum")
    # Keep the chosen distribution, never round a small order up over either budget.
    quantity = sum(sizes) * unit
    notional = total(prices, sizes) * unit
    avg = notional / quantity
    loss = total(losses, sizes)
    require(loss <= risk_limit and total(margins, sizes) <= margin_limit, "risk")
    cross = not dec(raw["leverage"])
    old = dec(raw.get("cross_leverage_limit") or 0) if cross else dec(raw["leverage"])
    immediate = sum(p >= edge if long else p <= edge for p in prices)
    return {
        "bestPrice": float(edge), "immediateCount": immediate,
        "immediateQuantity": float(unit * sum(sizes[:immediate])),
        "orders": [{"price": fmt(p), "size": fmt(step * n * (1 if long else -1)),
                    "quantity": float(unit * n)} for p, n in zip(prices, sizes)],
        "quantity": float(quantity), "average": float(avg), "margin": float(notional / leverage),
        "loss": float(loss), "profit": float(quantity * (abs(tp - avg) - cost(avg, tp))),
        "equity": float(equity), "riskLimit": float(risk_limit), "marginLimit": float(margin_limit),
        "mode": "CROSS" if cross else "ISOLATED", "previousLeverage": float(old),
        "feeBps": float(fee * 10000), "slipBps": float(SLIP * 10000),
        "tick": fmt(tick), "step": fmt(step), "mult": fmt(mult), "minimum": fmt(minimum),
    }
