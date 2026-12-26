"""Stored signals are computed on the same adjusted bars a backtest reads."""

from __future__ import annotations

import datetime as dt
import math

import pytest

from quantlab.execution import ExecutionConfig, adjustments
from quantlab.signals import materialize as mat
from quantlab.signals.engine import compute_signals
from quantlab.signals.registry import tradeable_rules
from quantlab.synthetic.generator import Bar

SPLIT_AT = 150
RATIO = 20


def _bars(divide_before: float = 1.0):
    """A wavy series; closes before SPLIT_AT are scaled up by ``divide_before``."""
    out = []
    day = dt.date(2023, 1, 2)
    for i in range(300):
        close = (100 + 0.2 * i + 12 * math.sin(i / 9)) * (divide_before if i < SPLIT_AT else 1.0)
        out.append(
            Bar(
                date=(day + dt.timedelta(days=i)).isoformat(),
                open=close,
                high=close * 1.01,
                low=close * 0.99,
                close=close,
                volume=int(1_000_000 / (divide_before if i < SPLIT_AT else 1.0)),
            )
        )
    return out


class _Cursor:
    def __init__(self, conn):
        self.conn = conn

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def executemany(self, sql, rows):
        self.conn.inserted.extend(rows)


class _Catalog:
    """Hands out rule ids and records what is inserted."""

    def __init__(self):
        self.rule_ids: dict[int, str] = {}
        self.inserted: list[tuple] = []

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def execute(self, sql, params=None):
        if "INSERT INTO signal_rules" in sql:
            self.rule_ids[len(self.rule_ids) + 1] = params[0]
        conn = self

        class _Row:
            def fetchone(self):
                return (len(conn.rule_ids),)

        return _Row()

    def cursor(self):
        return _Cursor(self)

    def commit(self):
        pass


class _Warehouse:
    def __init__(self):
        self.conn = _Catalog()

    def catalog(self):
        return self.conn


@pytest.fixture()
def split_warehouse(monkeypatch):
    raw = _bars(divide_before=RATIO)
    action = {
        "symbol": "AAA.US",
        "ex_date": raw[SPLIT_AT].date,
        "action_type": "split",
        "split_ratio": float(RATIO),
        "dividend": None,
    }
    calls = []

    def actions(wh, symbols, start, end):
        calls.append((symbols, start, end))
        return [action]

    monkeypatch.setattr(
        mat.warehouse,
        "iter_symbol_bars",
        lambda wh, symbols=None: iter([("AAA.US", 1, raw), ("EMPTY.US", 2, [])]),
    )
    monkeypatch.setattr(mat.warehouse, "corporate_actions", actions)
    return raw, action, calls


def _keys(signals):
    return sorted((s.rule_name, s.date, s.direction) for s in signals)


def test_a_split_leaves_stored_signals_as_if_the_price_never_jumped(split_warehouse):
    raw, _, calls = split_warehouse
    wh = _Warehouse()

    written = mat.materialize(wh)

    stored = sorted((wh.conn.rule_ids[row[1]], row[2], row[3]) for row in wh.conn.inserted)
    rules = tradeable_rules()
    assert written == len(stored) > 0
    assert stored == _keys(compute_signals({"AAA.US": _bars()}, rules=rules))
    # The raw series really would have said something else.
    assert stored != _keys(compute_signals({"AAA.US": raw}, rules=rules))
    # One read for the whole batch, and none for an instrument without bars.
    assert calls == [(["AAA.US"], raw[0].date, raw[-1].date)]


def test_stored_signals_read_the_bars_a_default_backtest_reads(split_warehouse):
    raw, action, _ = split_warehouse

    [(symbol, _, bars)] = mat.iter_signal_bars(_Warehouse())

    expected, _ = adjustments.signal_view(
        {symbol: raw}, [action], ExecutionConfig().price_adjustment, raw[-1].date
    )
    assert bars == expected[symbol]


def test_nothing_to_load_reads_no_actions(monkeypatch):
    monkeypatch.setattr(mat.warehouse, "iter_symbol_bars", lambda wh, symbols=None: iter([]))
    assert list(mat.iter_signal_bars(_Warehouse())) == []


def test_instruments_are_loaded_a_batch_at_a_time(monkeypatch):
    """The job shares the API's memory limit: it must not hold the catalogue."""
    batch = mat.ACTION_BATCH
    bars = _bars()
    loaded, asked = [], []

    def stream(wh, symbols=None):
        for i in range(2 * batch + 1):
            loaded.append(i)
            yield f"S{i:03d}.US", i, bars

    def actions(wh, symbols, start, end):
        asked.append(len(symbols))
        return []

    monkeypatch.setattr(mat.warehouse, "iter_symbol_bars", stream)
    monkeypatch.setattr(mat.warehouse, "corporate_actions", actions)

    rows = mat.iter_signal_bars(_Warehouse())
    next(rows)
    assert len(loaded) == batch

    assert len(list(rows)) == 2 * batch
    assert asked == [batch, batch, 1]
