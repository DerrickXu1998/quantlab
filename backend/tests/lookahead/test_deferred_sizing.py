"""An order that fills after its signal bar is sized on what was known then.

Each test changes only what happens *after* the order was placed and checks
that quantity and stop do not move.
"""

from __future__ import annotations

import datetime as dt

import pytest

from quantlab.execution import CorporateAction, Decision, ExecutionConfig, simulate
from quantlab.synthetic.generator import Bar

DAYS = [(dt.date(2024, 1, 1) + dt.timedelta(days=i)).isoformat() for i in range(40)]
SIGNAL = 30
FILL = SIGNAL + 1
DEFERRED = ["next_open", "next_close", "next_typical"]


def _bar(day, o, h, lo, c):
    return Bar(date=day, open=o, high=h, low=lo, close=c, volume=10_000_000)


def _wavy():
    """Alternating 100 / 101 closes: a small, well-defined volatility and ATR."""
    return [_bar(d, 100.5, 101.5, 99.5, 100.0 + i % 2) for i, d in enumerate(DAYS)]


def _buy(symbol, day):
    return Decision(date=day, symbol=symbol, direction="bullish", kind="entry")


def _config(**kwargs):
    base = {"commission_bps": 0.0, "slippage_bps": 0.0, "max_volume_participation": None}
    return ExecutionConfig(**{**base, **kwargs})


def _entry(result, symbol):
    return next(f for f in result.fills if f.symbol == symbol and f.side == "buy")


@pytest.mark.parametrize("timing", DEFERRED)
def test_another_holdings_close_on_the_fill_day_does_not_size_the_order(timing):
    quantities = []
    for held_close in (100.0, 200.0):
        held = _wavy()
        held[FILL] = _bar(DAYS[FILL], 100.0, max(held_close, 101.0), 99.0, held_close)
        result = simulate(
            ["A", "B"],
            {"A": held, "B": _wavy()},
            [_buy("A", DAYS[5]), _buy("B", DAYS[SIGNAL])],
            _config(position_sizing="fixed_fraction", sizing_value=0.4, fill_timing=timing),
        )
        quantities.append(_entry(result, "B").qty)
    assert quantities[0] == pytest.approx(quantities[1])


def _volatile_fill_day(close):
    bars = _wavy()
    bars[FILL] = _bar(DAYS[FILL], 100.0, max(close, 101.0), 99.9, close)
    return bars


def test_the_fill_days_own_move_does_not_size_a_volatility_target():
    config = _config(position_sizing="volatility_target", sizing_value=0.05)
    quantities = [
        _entry(
            simulate(["A"], {"A": _volatile_fill_day(c)}, [_buy("A", DAYS[SIGNAL])], config), "A"
        ).qty
        for c in (100.5, 130.0)
    ]
    assert quantities[0] == pytest.approx(quantities[1])


def test_the_fill_days_own_range_does_not_place_the_atr_stop():
    """Observed through the exit: both runs stop out at the same price."""
    config = _config(position_sizing="equal_weight", atr_stop_multiple=2.0)
    stops = []
    for close in (100.5, 130.0):
        bars = _volatile_fill_day(close)
        # Falls through any plausible stop, opening above it.
        bars[FILL + 1] = _bar(DAYS[FILL + 1], 100.0, 100.0, 50.0, 60.0)
        result = simulate(["A"], {"A": bars}, [_buy("A", DAYS[SIGNAL])], config)
        stops.append(next(f for f in result.fills if f.reason == "stop_loss").price)
    assert stops[0] == pytest.approx(stops[1])


@pytest.mark.parametrize(
    "action",
    [
        CorporateAction(DAYS[FILL], "split", split_ratio=2.0),
        CorporateAction(DAYS[FILL], "dividend", dividend=10.0),
    ],
)
def test_an_action_on_the_fill_day_does_not_change_the_equity_sized_on(action):
    """A split or dividend moves value between price and cash, not equity."""
    scale = 0.5 if action.is_split else 0.9
    held = [_bar(d, 100.0, 100.0, 100.0, 100.0) for d in DAYS[:FILL]] + [
        _bar(d, *([100.0 * scale] * 4)) for d in DAYS[FILL:]
    ]
    result = simulate(
        ["A", "B"],
        {"A": held, "B": [_bar(d, 100.0, 100.0, 100.0, 100.0) for d in DAYS]},
        [_buy("A", DAYS[5]), _buy("B", DAYS[SIGNAL])],
        _config(position_sizing="fixed_fraction", sizing_value=0.4),
        corporate_actions={"A": [action]},
    )
    assert _entry(result, "B").value == pytest.approx(0.4 * 100_000)


def test_signal_close_still_reads_its_own_bar():
    """It fills at that close, so the bar is complete by its own assumption."""
    config = _config(
        position_sizing="volatility_target", sizing_value=0.05, fill_timing="signal_close"
    )
    calm, wild = (
        _entry(
            simulate(["A"], {"A": _volatile_fill_day(c)}, [_buy("A", DAYS[FILL])], config), "A"
        ).value
        for c in (100.5, 130.0)
    )
    assert wild < calm
