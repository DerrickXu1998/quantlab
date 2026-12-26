"""Market cap pairs a price with the share count of that price's own day."""

from __future__ import annotations

import pytest

from quantlab.execution.adjustments import CorporateAction, adjust, is_share_split
from quantlab.signals.fundamental import pb_filter, pe_filter
from quantlab.storage import facts, warehouse
from quantlab.synthetic.generator import Bar

SPLIT = ("2024-06-10", 20.0)


def _row(concept, value, filed, period_end, start=None):
    return {
        "concept": concept, "value": value, "period_start": start,
        "period_end": period_end, "filed_at": filed,
    }


def _series(splits=(SPLIT,)):
    """100 shares, restated to 2,000 by the first filing after the split."""
    return facts.build_series(
        [
            _row("shares_outstanding", 100.0, "2024-02-01", "2023-12-31"),
            _row("shares_outstanding", 2_000.0, "2024-08-01", "2024-06-30"),
            _row("net_income", 1_000.0, "2024-02-01", "2023-12-31", "2023-01-01"),
            _row("equity", 5_000.0, "2024-02-01", "2023-12-31"),
        ],
        splits,
    )


def _bar(date, close):
    return Bar(date=date, open=close, high=close, low=close, close=close, volume=1)


BARS = [
    _bar("2024-06-07", 2000.0),
    _bar("2024-06-10", 100.0),
    _bar("2024-07-31", 100.0),
    _bar("2024-08-01", 100.0),
]


@pytest.mark.parametrize("bars", [BARS, adjust(BARS, [CorporateAction(SPLIT[0], "split", 20.0)])])
def test_a_split_does_not_move_pe_or_pb(bars):
    """Before it, between it and the next filing, and after that filing."""
    pe = [e.trigger_values["pe_ratio"] for e in pe_filter(bars, facts=_series(), max_pe=1000.0)]
    pb = [e.trigger_values["pb_ratio"] for e in pb_filter(bars, facts=_series())]
    assert pe == [200.0] * 4
    assert pb == [40.0] * 4


def test_the_split_applies_from_the_first_intraday_bar_of_its_ex_date():
    [event] = pe_filter([_bar("2024-06-10T09:30", 100.0)], facts=_series())
    assert event.trigger_values["pe_ratio"] == 200.0


def test_a_filing_dated_on_the_ex_date_already_counts_the_new_shares():
    assert _series().share_ratio("2024-06-10", "2024-07-01") == 1.0
    assert _series().share_ratio("2024-06-09", "2024-07-01") == 20.0


def test_the_screen_uses_the_split_terms_of_the_close_it_has():
    def pe(last):
        return warehouse._screen_values(["pe"], _series(), last, "2024-06-10", 455)["pe"]

    assert pe(("2024-06-10", 100.0)) == 200.0
    # The ex-date's bar has not arrived: the last close is still pre-split.
    assert pe(("2024-06-07", 2000.0)) == 200.0


@pytest.mark.parametrize("ratio", [20.0, 2.0, 1.5, 1.333333, 1.05, 0.125, 0.1, 0.05, 50.0])
def test_real_splits_change_the_share_count(ratio):
    assert is_share_split(ratio)


@pytest.mark.parametrize("ratio", [1.0, 1.046, 1.2814, 0.0])
def test_spin_offs_recorded_as_splits_do_not(ratio):
    assert not is_share_split(ratio)


def test_loading_share_counts_brings_the_splits_with_them(monkeypatch):
    class _Rows:
        def __init__(self, rows):
            self.rows = rows

        def fetchall(self):
            return self.rows

    class _Conn:
        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def execute(self, sql, params=None):
            return _Rows(
                [(1, "shares_outstanding", None, "2023-12-31", "2024-02-01", 100.0, "", 1, "sec")]
            )

    class _Wh:
        def catalog(self):
            return _Conn()

    asked = []

    def actions(wh, symbols, start, end):
        asked.append(end)
        base = {"symbol": "A.US", "dividend": None, "action_type": "split"}
        return [
            {**base, "ex_date": "2024-03-01", "split_ratio": 1.046},
            {**base, "ex_date": "2024-06-10", "split_ratio": 20.0},
        ]

    monkeypatch.setattr(warehouse, "_instrument_ids", lambda wh, symbols: {"A.US": 1})
    monkeypatch.setattr(warehouse, "corporate_actions", actions)

    loaded = warehouse.load_facts_for(
        _Wh(), ["A.US"], ["shares_outstanding"], "2024-01-01", "2024-12-31"
    )
    assert loaded["A.US"].splits == (SPLIT,)

    warehouse.load_facts_for(_Wh(), ["A.US"], ["equity"], "2024-01-01", "2024-12-31")
    assert asked == ["2024-12-31"]  # only read when a share count is
