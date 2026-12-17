"""Replay engine: a run's window as a chronological event stream.

Pure computation (Constitutions I and VI): ``replay_events`` takes the run
record, its stored signals and its window's bars, and yields typed events in
strict chronological order -- bars first on each date, then the signals that
fire that day, then the fills they produced, then one equity mark. A signal
therefore never precedes the bar event of its own date, and the simulator never
touches a later bar (Constitution VII).

The book is driven by :class:`~quantlab.execution.ExecutionSimulator`, the same
engine that produced the run and that ``research.performance`` re-executes. This
module used to carry its own copy of the sizing and pairing rules, which meant
a replay and its performance report agreed only for as long as somebody kept
two implementations in step by hand. They now cannot disagree.

That change also fixed a quieter bug: the old replay reduced every bar to its
close before the simulator saw it, so a stop or a target -- which are triggered
by a session's high and low -- could never fire in a replay even when the run
that produced the same numbers had them.
"""

from __future__ import annotations

from collections.abc import Callable, Iterator
from dataclasses import asdict, dataclass
from typing import Any

from quantlab.execution import ExecutionConfig, ExecutionSimulator
from quantlab.execution.engine import DayState, mark_session
from quantlab.research import performance
from quantlab.research.runner import execution_config_for
from quantlab.strategy import opening_rebalance


@dataclass(frozen=True)
class ReplayBar:
    """One trading date's closes, compact: only run symbols with a bar."""

    date: str
    closes: dict[str, float]


@dataclass(frozen=True)
class ReplaySignal:
    """A stored signal as it fires on its date."""

    date: str
    symbol: str
    direction: str
    trigger_values: dict[str, Any]
    data_window_end: str
    #: entry / exit / both -- what the strategy meant by it.
    kind: str = "both"


@dataclass(frozen=True)
class ReplayFill:
    """A trade the simulator executed."""

    date: str
    symbol: str
    side: str  # "buy" | "sell" | "short" | "cover"
    qty: float
    price: float
    value: float
    realized_pnl: float
    #: "signal" on the way in; on the way out, which criterion closed it.
    reason: str = "signal"
    commission: float = 0.0
    slippage: float = 0.0
    #: Exchange-local HH:MM when minute bars placed the fill inside the session.
    time: str | None = None


@dataclass(frozen=True)
class ReplayEquity:
    """End-of-date book state, emitted once per replayed date."""

    date: str
    equity: float
    cash: float
    positions: int
    realized_pnl: float


@dataclass(frozen=True)
class ReplaySummary:
    """Terminal event: the whole replay reduced to its metrics."""

    run_id: str
    days: int
    initial_cash: float
    final_equity: float
    total_return: float
    sharpe_ratio: float | None
    max_drawdown: float
    win_rate: float | None
    trade_count: int
    winning_trades: int
    losing_trades: int
    assumptions: list[str]
    exit_reasons: dict[str, int] | None = None
    total_commission: float = 0.0
    total_slippage: float = 0.0
    total_borrow: float = 0.0
    total_dividends: float = 0.0
    #: False when this stream was recorded as the run completed. True when the
    #: run predates recorded replays and it was rebuilt once by re-executing
    #: the run on the data as it stood then -- which may have changed since
    #: the run itself executed.
    reconstructed: bool = False


ReplayEvent = ReplayBar | ReplaySignal | ReplayFill | ReplayEquity | ReplaySummary

_KIND = {
    ReplayBar: "bar",
    ReplaySignal: "signal",
    ReplayFill: "fill",
    ReplayEquity: "equity",
    ReplaySummary: "summary",
}


def kind_of(event: ReplayEvent) -> str:
    """The frame kind an event is sent as ("bar", "fill", ...)."""
    return _KIND[type(event)]


def to_dict(event: ReplayEvent) -> dict:
    """JSON-ready frame payload; the ``event`` field carries the kind."""
    body = asdict(event)
    body["event"] = _KIND[type(event)]
    return body


def load_replay_inputs(backend, experiments, run: dict) -> tuple[list[dict], dict]:
    """The I/O seam: everything a replay needs, loaded once.

    Bars are loaded from the run's warm-up start, not its window start. The
    reported events still begin at the window -- no decision exists before it --
    but an ATR stop set on the first session needs the sessions behind it, and
    loading only the window silently disabled it.
    """
    from quantlab.research import runner as research_runner

    signals = experiments.get_run_signals(run["id"])
    config = execution_config_for(run)
    loaded_from = warmup_start(run, config)
    # At the run's own frequency: an intraday run re-executes on its bars.
    bars = research_runner.load_bars(
        backend, list(run["symbols"]), loaded_from, run["end_date"], config
    )
    return signals, bars


def _lookback_days(run: dict) -> int:
    """The warm-up a run that did not record its own loaded under.

    Runs record where their warm-up began (``loaded_from``); one from before
    that never did, and every such run loaded it from each rule's DECLARED
    lookback -- warm-up sized by the run's parameters came with the record.
    Its one-time rebuild loads the same span, so only the data has moved.
    """
    from quantlab.strategy import StrategySpec, StrategyValidationError

    stored = run.get("strategy")
    if stored:
        try:
            return StrategySpec.from_dict(stored).declared_lookback_days
        except (StrategyValidationError, ValueError, KeyError, TypeError):
            pass
    # A run recorded before strategies existed, or one whose spec this build
    # cannot read: the rule it names, then nothing.
    from quantlab.signals.registry import get_rule

    try:
        return get_rule(run["model_name"], run.get("model_version")).lookback_days
    except (KeyError, TypeError):
        return 0


def warmup_start(run: dict, config: ExecutionConfig) -> str:
    """Where a stored run's bars begin: where it recorded loading them from,
    or, for a run that predates that, where it loaded them then."""
    recorded = (run.get("execution_summary") or {}).get("loaded_from")
    if recorded:
        return recorded
    from datetime import date

    from quantlab.research import runner as research_runner

    return research_runner.warmup_start_for(
        date.fromisoformat(run["start_date"]), _lookback_days(run), config.bar_frequency
    )


def load_corporate_actions(backend, run: dict, config: ExecutionConfig | None = None) -> dict:
    """The splits and dividends a stored run applies, grouped for the engine.

    Loaded over the same warm-up span as its bars, and empty for a run that
    traded raw prices (``price_adjustment == "none"``, which includes every
    run recorded before the setting existed).
    """
    from quantlab.execution import adjustments

    config = config or execution_config_for(run)
    if config.price_adjustment == "none":
        return {}
    loaded_from = warmup_start(run, config)
    rows = backend.corporate_actions(list(run["symbols"]), loaded_from, run["end_date"])
    return adjustments.by_symbol(rows, config.price_adjustment, end=run["end_date"])


def replay_events(
    run: dict,
    signals: list[dict],
    bars_by_symbol: dict,
    *,
    initial_cash: float | None = None,
    step: int = 1,
    config: ExecutionConfig | None = None,
    corporate_actions: dict | None = None,
    minute_source: Any = None,
    simulator: ExecutionSimulator | None = None,
    on_day: Callable[[DayState], None] | None = None,
) -> Iterator[ReplayEvent]:
    """Yield the run's window as a chronological event stream.

    ``step`` thins bar events to every Nth date (equity, signal and fill events
    are never thinned); a date that carries a signal always gets its bar event
    regardless, so a fill never appears without the price that produced it.

    ``simulator`` (built over the same inputs) and ``on_day`` -- called for
    every walked date, warm-up included -- let a caller reuse this one walk,
    e.g. to compute the run's performance from it without simulating again.
    """
    symbols = list(run["symbols"])
    config = config or execution_config_for(run)
    if initial_cash is not None and initial_cash != config.initial_capital:
        from dataclasses import replace

        config = replace(config, initial_capital=initial_cash)

    decisions = performance.to_decisions(signals)
    signals_on: dict[str, list[dict]] = {}
    for signal in signals:
        signals_on.setdefault(signal["date"], []).append(signal)
    for same_day in signals_on.values():
        same_day.sort(key=lambda s: s["symbol"])  # deterministic within a date

    if simulator is None:
        simulator = ExecutionSimulator(
            symbols, bars_by_symbol, config, corporate_actions, minute_source,
            window_start=opening_rebalance(run.get("strategy"), run.get("start_date")),
        )
    # Absent when a caller hands over only the window's bars and has no warm-up
    # to skip -- in which case every date supplied is part of the replay.
    window_start = run.get("start_date")
    curve: list[performance.EquityPoint] = []
    emitted = 0

    for day in simulator.iter_days(decisions):
        if on_day is not None:
            on_day(day)
        # Warm-up sessions are inputs, not part of the period being replayed.
        # Nothing can have happened in them: no decision is dated there.
        if window_start is not None and day.date < window_start:
            continue

        # A day with a signal or a fill always keeps its bar frame: a fill
        # never appears without the prices it filled against.
        if day.closes and (emitted % step == 0 or day.date in signals_on or day.fills):
            yield ReplayBar(date=day.date, closes=day.closes)
        emitted += 1

        for signal in signals_on.get(day.date, []):
            yield ReplaySignal(
                date=day.date,
                symbol=signal["symbol"],
                direction=signal["direction"],
                trigger_values=signal["trigger_values"],
                data_window_end=signal["data_window_end"],
                kind=signal.get("kind") or "both",
            )

        for fill in day.fills:
            yield ReplayFill(
                date=fill.date,
                symbol=fill.symbol,
                side=fill.side,
                qty=fill.qty,
                price=fill.price,
                value=fill.value,
                realized_pnl=fill.realized_pnl,
                reason=fill.reason,
                commission=fill.commission,
                slippage=fill.slippage,
                time=fill.time,
            )

        yield ReplayEquity(
            date=day.date,
            equity=day.equity,
            cash=day.cash,
            positions=day.positions,
            realized_pnl=day.realized_pnl,
        )
        # One mark per session, as performance keeps it: an intraday run's
        # recorded summary must agree with its performance, not count bars.
        mark_session(curve, day)

    yield summary_event(run["id"], simulator, curve)


def summary_event(
    run_id: str,
    simulator: ExecutionSimulator,
    curve: list[performance.EquityPoint],
) -> ReplaySummary:
    """Reduce a finished simulation to its terminal event.

    Shared by the batch replay and the live (Kafka-consumed) replay so both
    paths reduce the book with exactly the same helpers.
    """
    trades = simulator.trades()
    stats = performance.metrics(curve, trades, simulator.config.initial_capital)
    summary = simulator.summary()
    reasons: dict[str, int] = {}
    for trade in trades:
        reasons[trade.exit_reason] = reasons.get(trade.exit_reason, 0) + 1

    return ReplaySummary(
        run_id=run_id,
        days=len(curve),
        initial_cash=simulator.config.initial_capital,
        final_equity=curve[-1].value if curve else simulator.config.initial_capital,
        total_return=stats.total_return,
        sharpe_ratio=stats.sharpe_ratio,
        max_drawdown=stats.max_drawdown,
        win_rate=stats.win_rate,
        trade_count=stats.trade_count,
        winning_trades=stats.winning_trades,
        losing_trades=stats.losing_trades,
        # Generated from the criteria that actually ran, not a fixed tuple.
        assumptions=simulator.config.assumptions(),
        exit_reasons=dict(sorted(reasons.items())),
        total_commission=summary.total_commission,
        total_slippage=summary.total_slippage,
        total_borrow=summary.total_borrow,
        total_dividends=summary.total_dividends,
    )


#: Kept as a name for callers that imported it. It is no longer the source of
#: truth -- assumptions are generated per run from the execution criteria that
#: ran -- and reads as the default configuration's disclosure.
ASSUMPTIONS = tuple(ExecutionConfig().assumptions())
