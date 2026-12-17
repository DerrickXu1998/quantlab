"""Monthly cross-sectional feature ranking for portfolio-allocation strategies."""

from __future__ import annotations

import math
from bisect import bisect_left, bisect_right
from dataclasses import dataclass
from typing import Any

import numpy as np

from quantlab.execution.bars import BarSeries, column
from quantlab.execution.engine import Decision
from quantlab.indicators.builtins import rolling_max
from quantlab.strategy.spec import RankingSpec

#: How many union-calendar sessions old a name's last bar may be and still be
#: ranked on a rebalance date: a halt or a one-day gap must not read as the
#: name dropping out of the ranking (and a held name being sold).
MAX_STALE_SESSIONS = 5


def _top(count: int, quantile: float) -> int:
    """How many of ``count`` ranked names sit above ``quantile``. Rounded
    first: 10 * (1 - 0.7) is 3.0000000000000004, which must be 3, not 4."""
    return math.ceil(round(count * (1.0 - quantile), 9))


def _whole(ok: np.ndarray, window: int) -> np.ndarray:
    """At each index: whether all ``window`` values ending there are ``ok``."""
    out = np.zeros(len(ok), dtype=bool)
    if len(ok) >= window:
        bad = np.concatenate(([0], np.cumsum(~ok)))
        out[window - 1 :] = bad[window:] == bad[:-window]
    return out


@dataclass(frozen=True)
class _Series:
    dates: list[str]
    #: The feature at each bar, NaN where it is undefined (warm-up, bad data,
    #: or below SMA200 when an uptrend is required). Computed once per name.
    value: np.ndarray


def _series(bars: Any, spec: RankingSpec) -> _Series:
    dates = (
        [str(stamp) for stamp in bars.stamps]
        if isinstance(bars, BarSeries)
        else [bar.date for bar in bars]
    )
    close = np.asarray(column(bars, "close"), dtype=float)
    finite = np.isfinite(close)
    usable = finite & (close > 0)
    value = np.full(len(close), np.nan)
    if spec.feature == "momentum_12_1":
        # close[t-21] / close[t-252] - 1, both closes usable.
        if len(close) > 252:
            recent, base = close[231:-21], close[:-252]
            ok = usable[231:-21] & usable[:-252]
            value[252:] = np.where(ok, recent / np.where(ok, base, 1.0) - 1.0, np.nan)
    else:
        # close[t] over the max of the 252 closes to t, all usable.
        ok = _whole(usable, 252)
        value[ok] = close[ok] / rolling_max(close, 252)[ok]
    if spec.require_uptrend:
        # Strictly above the mean of the 200 closes to t, all finite.
        above = np.zeros(len(close), dtype=bool)
        if len(close) >= 200:
            mean = np.lib.stride_tricks.sliding_window_view(close, 200).mean(axis=1)
            above[199:] = close[199:] > mean
        value[~(above & _whole(finite, 200))] = np.nan
    return _Series(dates, value)


def compose_ranking(
    spec: RankingSpec,
    bars_by_symbol: dict[str, list[Any]],
    symbols: list[str],
    *,
    start_date: str | None = None,
) -> tuple[list[Decision], Any]:
    """Rank on each month's first union-calendar session, with a hold buffer,
    and on the first session on or after ``start_date`` (a window opening
    mid-month). Each name is ranked as of its last bar at most
    MAX_STALE_SESSIONS old."""
    from quantlab.strategy.compose import CompositionStats

    series = {
        symbol: _series(bars_by_symbol[symbol], spec)
        for symbol in symbols
        if bars_by_symbol.get(symbol) is not None and len(bars_by_symbol[symbol])
    }
    calendar = sorted({date for item in series.values() for date in item.dates})
    session = {date: i for i, date in enumerate(calendar)}
    rebalances = {
        date for i, date in enumerate(calendar) if i == 0 or date[:7] != calendar[i - 1][:7]
    }
    opening_date: str | None = None
    if start_date is not None:
        opening = bisect_left(calendar, start_date)
        if opening < len(calendar):
            opening_date = calendar[opening]
            rebalances.add(opening_date)
    rebalance_dates = sorted(rebalances)

    active: set[str] = set()
    decisions: list[Decision] = []
    for date in rebalance_dates:
        if date == opening_date:
            # The engine holds nothing as the window opens: rank from an empty book.
            active = set()
        ranked: list[tuple[float, str, str]] = []  # (value, symbol, bar ranked on)
        for symbol in symbols:
            item = series.get(symbol)
            if item is None:
                continue
            # Its last bar to the date; only a held name may be ranked on an older one.
            index = bisect_right(item.dates, date) - 1
            if index < 0:
                continue
            as_of = item.dates[index]
            stale = session[date] - session[as_of]
            if stale > (MAX_STALE_SESSIONS if symbol in active else 0):
                continue
            value = item.value[index]
            if not math.isnan(value):
                ranked.append((float(value), symbol, as_of))
        ranked.sort(key=lambda item: (-item[0], item[1]))
        count = len(ranked)
        new_active: set[str] = set()
        if count:
            entry_count = max(1, _top(count, spec.entry_quantile))
            exit_count = max(entry_count, _top(count, spec.exit_quantile))
            entries = {symbol for _, symbol, _ in ranked[:entry_count]}
            retained = {symbol for _, symbol, _ in ranked[:exit_count]}
            new_active = entries | (active & retained)

        for rank, (value, symbol, as_of) in enumerate(ranked, start=1):
            if symbol not in new_active:
                continue
            decisions.append(
                Decision(
                    date=date,
                    symbol=symbol,
                    kind="entry",
                    direction="bullish",
                    trigger_values={
                        "_components": ["ranking"],
                        "_logic": "ranking",
                        "_score": (count - rank + 1) / count,
                        "ranking.feature": spec.feature,
                        "ranking.value": value,
                        "ranking.rank": rank,
                        "ranking.universe_size": count,
                    },
                    data_window_end=as_of,
                )
            )
        for symbol in sorted(active - new_active):
            decisions.append(
                Decision(
                    date=date,
                    symbol=symbol,
                    kind="exit",
                    direction="bearish",
                    trigger_values={"_components": ["ranking"], "_logic": "ranking"},
                    data_window_end=date,
                )
            )
        active = new_active

    kind_order = {"exit": 0, "entry": 1}
    decisions.sort(
        key=lambda decision: (
            decision.symbol,
            decision.date,
            kind_order[decision.kind],
            decision.direction,
        )
    )
    stats = CompositionStats(
        # As compose counts it: every evaluation, warm-up included, of a
        # name that has bars.
        dates_evaluated=len(rebalance_dates) * len(series),
        entry_decisions=sum(decision.kind == "entry" for decision in decisions),
        exit_decisions=sum(decision.kind == "exit" for decision in decisions),
    )
    return decisions, stats
