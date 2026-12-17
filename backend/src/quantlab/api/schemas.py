"""Pydantic v2 response models mirroring contracts/openapi.yaml exactly."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, SecretStr

from quantlab.auth.passwords import MAX_PASSWORD_LENGTH

Dataset = Literal["sqlite", "warehouse"]
"""Which store answered. Two runs from different datasets are never directly
comparable, however identical their configuration."""


class Health(BaseModel):
    status: Literal["ok"] = "ok"
    dataset: Dataset
    seeded: bool
    signal_count: int
    #: Whether this deployment demands a bearer token. The SPA reads it to
    #: decide whether to show a sign-in gate at all, so the local demo still
    #: boots straight into the app.
    auth_required: bool = True


class Instrument(BaseModel):
    symbol: str
    name: str
    currency: str
    # Synthetic-demo only: a generated instrument is built to follow a known
    # regime, which is what makes the demo assertable. Real ingested
    # instruments have no such label, so the field is nullable rather than
    # carrying a fabricated one.
    regime_profile: Literal["trending", "mean_reverting", "volatile", "mixed"] | None = None
    bar_count: int
    signal_count: int


class InstrumentList(BaseModel):
    total: int
    items: list[Instrument]


class PriceBar(BaseModel):
    symbol: str
    date: str
    open: float
    high: float
    low: float
    close: float
    volume: int
    # The provider that supplied the bar at ingest (yahoo, fred, boe, ...), or
    # "synthetic" for generated data. Optional so older stores still validate.
    source: str | None = None


class PriceBarList(BaseModel):
    total: int
    items: list[PriceBar]


class Signal(BaseModel):
    id: int
    symbol: str
    date: str
    rule_name: str
    rule_version: str
    parameters: dict[str, Any]
    direction: Literal["bullish", "bearish"]
    trigger_values: dict[str, Any]
    data_window_end: str


class SignalList(BaseModel):
    total: int
    items: list[Signal]


class Error(BaseModel):
    detail: str


# --- Model catalog and experiment runs (feature 005) -----------------------


class ParamSpec(BaseModel):
    name: str
    type: Literal["int", "float", "bool", "enum"]
    default: Any
    minimum: float | None = None
    maximum: float | None = None
    choices: list[Any] | None = None
    description: str = ""


class Model(BaseModel):
    name: str
    version: str
    parameters: list[ParamSpec]
    lookback_days: int
    scale_class: Literal["scale_free", "price_scaled"]
    direction_semantics: str
    # Catalogue metadata, so a builder can group and gate rules without
    # hardcoding anything about any of them (Constitution II).
    category: Literal[
        "trend", "momentum", "mean_reversion", "volatility", "volume", "fundamental"
    ] = "trend"
    summary: str = ""
    #: Which strategy slots this rule may fill. A rule that reports a regime
    #: rather than a tradeable event advertises ["filter"] only.
    roles: list[Literal["entry", "exit", "filter"]] = ["entry", "exit"]
    #: Fundamental concepts this rule cannot work without. Empty for every rule
    #: that reads only bars. The builder reports them so a user can be told
    #: which of their instruments will never trade before they run, not after
    #: (docs/FUNDAMENTALS.md §5.1).
    requires_facts: list[str] = []
    # Other instruments' series the rule reads (e.g. VIX.FRED for the macro gate).
    requires_series: list[str] = []


class ModelList(BaseModel):
    total: int
    items: list[Model]


class RunRequest(BaseModel):
    """Either shape of run request.

    Exactly one of ``model_name``, ``strategy_id`` or ``strategy`` identifies
    what to run. The single-model form is unchanged and still supported; it is
    promoted internally into a one-rule strategy so there is one execution path
    and not a legacy branch that slowly stops matching the real one.
    """

    model_name: str | None = None
    model_version: str | None = None
    parameters: dict[str, Any] = {}
    symbols: list[str]
    start_date: str
    end_date: str
    strategy_id: str | None = None
    strategy: StrategyRequest | None = None
    #: Overrides the strategy's own execution criteria for this run only.
    execution: ExecutionConfigModel | None = None


class CorporateActionNotice(BaseModel):
    """A split or dividend inside a run's window. Reported, never applied:
    stored bars are unadjusted, so a split makes the series jump in a way that
    is an artefact rather than a market move."""

    instrument_id: int
    symbol: str
    ex_date: str
    action_type: Literal["split", "dividend"]
    split_ratio: float | None = None
    dividend: float | None = None


class FactCoverage(BaseModel):
    concepts: list[str]
    instruments_with_facts: int
    missing_by_concept: dict[str, int]
    instruments_missing_facts: list[str]
    #: The first date every concept had a filing for some requested name.
    fundamentals_start: str | None = None
    #: The start as submitted, when it was before ``fundamentals_start`` or
    #: ``lookback_start`` and the run was started at the later of the two.
    requested_start_date: str | None = None
    #: The earliest start the fundamentals lookback cap (three years) allows.
    lookback_start: str | None = None


class RunCoverage(BaseModel):
    instruments_requested: int
    instruments_with_data: int
    instruments_full_warmup: int
    facts: FactCoverage | None = None


class RunSummary(BaseModel):
    """A run against its benchmark, as its history row shows it.

    Stored when the run's results are, so the run list reads it rather than
    recomputing anything. The benchmark is equal-weight buy-and-hold of the
    run's own selection over its own window.
    """

    benchmark_return: float | None = None
    #: The strategy's total return minus the benchmark's.
    excess_return: float | None = None
    alpha: float | None = None
    beta: float | None = None
    information_ratio: float | None = None
    #: Both curves as growth of 1 from the strategy's starting value, sampled
    #: to a few dozen points: enough for a row's chart, nothing more.
    equity_spark: list[float] = []
    benchmark_spark: list[float] = []


class Run(BaseModel):
    id: str
    name: str | None = None
    model_name: str
    model_version: str
    parameters: dict[str, Any]
    symbols: list[str]
    start_date: str
    end_date: str
    #: queued -> running -> completed | failed | cancelled. Results (signals,
    #: coverage, performance) exist only on a completed run.
    status: Literal["queued", "running", "completed", "failed", "cancelled"]
    error: str | None = None
    #: What kind of fix a failed run needs: data (the selection or the store),
    #: validation (the strategy or window), limit (too large), worker (the
    #: process running it stopped; try again).
    error_category: Literal["data", "validation", "limit", "worker"] | None = None
    #: When it was submitted. Kept as created_at for clients that predate the queue.
    created_at: str
    started_at: str | None = None
    finished_at: str | None = None
    #: Position among every queued run, 1 = next to start. Null unless queued.
    queue_position: int | None = None
    #: Bars the run reads, estimated from weekdays at submission.
    estimated_bars: int | None = None
    attempts: int = 0
    #: A running run asked to stop; it stops at the worker's next checkpoint.
    cancel_requested: bool = False
    #: The run's headline performance (performance.metrics), stored when it
    #: completed. Null until then; on older runs, until the worker has
    #: computed their results once.
    metrics: PerformanceMetrics | None = None
    #: The rest of the history row: the strategy against buy-and-hold of the
    #: same selection, stored with the metrics. Null exactly when they are.
    summary: RunSummary | None = None
    #: Why an older run's results could not be computed, when they could not.
    results_error: str | None = None
    signal_count: int
    coverage: RunCoverage
    dataset: Dataset
    instrument_ids: list[int] | None = None
    ingest_run_ids: list[int] | None = None
    corporate_actions: list[CorporateActionNotice] = []
    re_runnable: bool = True
    model_available: bool = True
    # The strategy and criteria that actually ran, and what the engine did with
    # them. Null on runs recorded before either existed.
    strategy: dict[str, Any] | None = None
    execution: dict[str, Any] | None = None
    execution_summary: ExecutionSummaryModel | None = None


class RunList(BaseModel):
    total: int
    items: list[Run]


class ExperimentSignal(BaseModel):
    symbol: str
    date: str
    direction: Literal["bullish", "bearish"]
    trigger_values: dict[str, Any]
    data_window_end: str
    #: Whether this opens a position, closes one, or both. "both" is what a
    #: single-model run produces, and is what rows recorded before strategies
    #: existed mean.
    kind: Literal["entry", "exit", "both"] = "both"


class RunDetail(Run):
    signals: list[ExperimentSignal]


class RunNameRequest(BaseModel):
    name: str


class EquityPoint(BaseModel):
    date: str
    value: float


class Trade(BaseModel):
    symbol: str
    entry_date: str
    entry_price: float
    exit_date: str | None = None
    exit_price: float
    return_pct: float
    open: bool
    side: Literal["long", "short"] = "long"
    qty: float = 0.0
    #: Why the position closed. "the strategy said so" and "the stop caught it"
    #: are different facts about a strategy, and averaging them into one win
    #: rate hides which one is doing the work.
    exit_reason: Literal[
        "signal", "stop_loss", "take_profit", "trailing_stop", "max_holding",
        "end_of_window", "rebalance",
    ] = "signal"
    pnl: float = 0.0
    fees: float = 0.0
    #: Dividends received (long) or paid (short, negative) while held.
    dividends: float = 0.0
    #: Exchange-local HH:MM of the exit, when minute bars placed it.
    exit_time: str | None = None


class PerformanceMetrics(BaseModel):
    total_return: float
    # Null rather than 0.0 when undefined: a fabricated zero would read as
    # "measured, and mediocre" instead of "not measurable".
    sharpe_ratio: float | None = None
    max_drawdown: float
    win_rate: float | None = None
    trade_count: int
    winning_trades: int
    losing_trades: int


class CostBreakdown(BaseModel):
    commission: float = 0.0
    slippage: float = 0.0
    borrow: float = 0.0
    #: Net dividend cash: income, not a cost; shown beside the costs.
    dividends: float = 0.0


class BenchmarkRegression(BaseModel):
    """Daily strategy returns regressed on the run's equal-weight benchmark."""

    alpha: float
    beta: float
    r_squared: float
    correlation: float
    tracking_error: float | None = None
    information_ratio: float | None = None
    observations: int


class StudyPoint(BaseModel):
    date: str
    value: float


class Study(BaseModel):
    key: str
    label: str
    rule_name: str
    points: list[StudyPoint]


class RunStudies(BaseModel):
    run_id: str
    symbol: str
    studies: list[Study]


class RunPerformance(BaseModel):
    run_id: str
    initial_capital: float
    equity: list[EquityPoint]
    benchmark: list[EquityPoint]
    metrics: PerformanceMetrics
    trades: list[Trade]
    # Carried in the payload so the caveats cannot be lost by a UI refactor,
    # and now generated from the execution criteria that actually ran -- so a
    # result can no longer claim "no transaction costs" while having charged
    # them.
    assumptions: list[str]
    costs: CostBreakdown = CostBreakdown()
    exit_reasons: dict[str, int] = {}
    # Null when there are too few paired returns to estimate it.
    regression: BenchmarkRegression | None = None
    # Rebuilt later on the data as it then stood, not recorded at completion.
    reconstructed: bool = False


# --- Historical replay ------------------------------------------------------
#
# The SSE stream (GET /runs/{run_id}/replay/stream) is documented in the
# contract but carries no response_model -- its frames are the JSON form of
# quantlab.replay.engine's events, one `data: {json}\n\n` frame each.


class ReplaySummary(BaseModel):
    run_id: str
    days: int
    initial_cash: float
    # Null when undefined: a recorded replay stores NaN (a NaN close) as null.
    final_equity: float | None
    total_return: float | None
    # Null rather than 0.0 when undefined, as in PerformanceMetrics.
    sharpe_ratio: float | None = None
    max_drawdown: float | None
    win_rate: float | None = None
    trade_count: int
    winning_trades: int
    losing_trades: int
    assumptions: list[str]
    exit_reasons: dict[str, int] | None = None
    # Nullable like every recorded figure: a NaN (a cost on a missing close)
    # is stored as null, and a stored record must always be servable.
    total_commission: float | None = 0.0
    total_slippage: float | None = 0.0
    total_borrow: float | None = 0.0
    total_dividends: float | None = 0.0
    # True when the run predates recorded replays and this one was rebuilt once
    # by re-execution on the data as it then stood.
    reconstructed: bool = False


# --- Identity ---------------------------------------------------------------


class Credentials(BaseModel):
    email: str
    # The same ceiling as the registration policy's denial-of-service guard:
    # PBKDF2 over a megabyte-long "password" is a free CPU burn for an
    # attacker, and login never needs what registration would refuse.
    password: str = Field(max_length=MAX_PASSWORD_LENGTH)


class LiveConnectRequest(BaseModel):
    """A user's own IBKR login, for their own live prices (roadmap 4a).

    The password is a SecretStr so it never appears in a repr, a log line or
    an error; it is handed to the user's gateway, which keeps it until they
    disconnect, and no quantlab database stores it.
    """

    username: str = Field(min_length=1, max_length=64)
    password: SecretStr = Field(min_length=1, max_length=256)
    trading_mode: Literal["paper", "live"] = "paper"


class UserOut(BaseModel):
    id: str
    email: str
    created_at: str


class SessionOut(BaseModel):
    user: UserOut
    token: str
    expires_at: str


# --- Strategies and execution ----------------------------------------------


class StrategyComponentModel(BaseModel):
    rule_name: str
    rule_version: str | None = None
    parameters: dict[str, Any] = {}
    role: Literal["entry", "exit", "filter"] = "entry"
    weight: float = 1.0
    invert: bool = False


class ExecutionConfigModel(BaseModel):
    """Mirrors quantlab.execution.ExecutionConfig.

    Deliberately permissive here and strict in the library: the dataclass
    validates, and its ValueError becomes a 422 naming the field. Duplicating
    the bounds as pydantic constraints would mean two places to change and one
    of them eventually forgotten.
    """

    initial_capital: float = 100_000.0
    position_sizing: Literal[
        "equal_weight",
        "fixed_fraction",
        "fixed_notional",
        "volatility_target",
        "equal_active",
        "signal_strength",
        "signal_inverse_volatility",
    ] = "equal_weight"
    sizing_value: float | None = None
    max_positions: int | None = None
    max_position_pct: float = 1.0
    #: Portfolio allocation sizing (equal_active, signal_strength,
    #: signal_inverse_volatility) only, and refused under any other. None
    #: means the default: 100% gross exposure, no minimum score, on_signal
    #: rebalancing, no drift threshold, no turnover cap.
    target_exposure: float | None = None
    min_allocation_score: float | None = None
    rebalance_frequency: Literal["on_signal", "daily", "weekly", "monthly"] | None = None
    rebalance_threshold: float | None = None
    max_turnover: float | None = None
    fill_timing: Literal[
        "signal_close", "next_open", "next_close", "next_typical", "next_vwap"
    ] = "next_open"
    commission_bps: float = 1.0
    slippage_bps: float = 5.0
    max_volume_participation: float | None = 0.01
    order_expiry_days: int = 5
    stop_loss_pct: float | None = None
    take_profit_pct: float | None = None
    trailing_stop_pct: float | None = None
    atr_stop_multiple: float | None = None
    atr_period: int = 14
    max_holding_days: int | None = None
    min_holding_days: int = 0
    cooldown_days: int = 0
    allow_shorts: bool = False
    borrow_cost_bps: float = 0.0
    #: Splits and dividends: back-adjusted prices for signals, events for
    #: execution. ``none`` is raw prices throughout, as before it existed.
    price_adjustment: Literal["split_dividend", "split", "none"] = "split_dividend"
    #: daily (default) or minute: whether minute bars decide which protective
    #: level a session crossed first, and supply next_vwap fills.
    intraday_resolution: Literal["daily", "minute"] = "daily"
    #: The bars signals run on: daily, or intraday bars built from the minute
    #: feed. Intraday runs are capped by an estimated bar count.
    bar_frequency: Literal["1d", "1h", "15m", "5m"] = "1d"


class RankingSpecModel(BaseModel):
    model_config = ConfigDict(extra="forbid")

    feature: Literal["momentum_12_1", "high_52_week"] = "momentum_12_1"
    entry_quantile: float = 0.90
    exit_quantile: float = 0.80
    require_uptrend: bool = False


class StrategyRequest(BaseModel):
    name: str
    description: str = ""
    components: list[StrategyComponentModel]
    entry_logic: Literal["all", "any", "majority", "weighted"] = "all"
    exit_logic: Literal["all", "any", "majority", "weighted"] = "any"
    entry_threshold: float = 1.0
    exit_threshold: float = 1.0
    combine_window_days: int = 1
    execution: ExecutionConfigModel = ExecutionConfigModel()
    ranking: RankingSpecModel | None = None


class Strategy(StrategyRequest):
    id: str
    owner_id: str | None = None
    created_at: str
    updated_at: str
    #: Legal but probably unintended: no exit component, an unreachable
    #: combination, filters gating shorts. Reported rather than refused.
    warnings: list[str] = []


class StrategyList(BaseModel):
    total: int
    items: list[Strategy]


class StrategyTemplate(StrategyRequest):
    id: str
    collection: Literal["starter", "ai-quant-book", "systematic-trading"] = "starter"


class StrategyTemplateList(BaseModel):
    total: int
    items: list[StrategyTemplate]


class ExecutionSummaryModel(BaseModel):
    """What the engine did, including what it refused to do.

    The rejection counters matter as much as the fills: a strategy whose
    signals were mostly dropped for want of a free slot has not been tested,
    and without these it looks identical to one that signalled rarely.
    """

    orders: int = 0
    fills: int = 0
    rejected_no_cash: int = 0
    rejected_max_positions: int = 0
    rejected_cooldown: int = 0
    rejected_shorts_disabled: int = 0
    dropped_no_bar: int = 0
    total_commission: float = 0.0
    total_slippage: float = 0.0
    total_borrow: float = 0.0
    total_dividends: float = 0.0
    splits_applied: int = 0
    dividends_applied: int = 0
    minute_resolved_exits: int = 0
    minute_fallbacks: int = 0
    volume_limited_fills: int = 0
    expired_orders: int = 0
    unfilled_orders: int = 0
    requested_notional: float = 0.0
    filled_notional: float = 0.0
    unfilled_notional: float = 0.0
    #: Dates where the entry logic said both "long" and "short", and so said
    #: nothing. Neither side was taken.
    contradictions: int = 0


# --- Custom signal rules (feature 008) -----------------------------------------


class CustomRuleRequest(BaseModel):
    """Create: template + config, both validated against the template registry."""

    model_config = ConfigDict(extra="forbid")

    name: str = Field(min_length=1, max_length=200)
    template: str
    config: dict[str, Any]


class CustomRuleUpdateRequest(BaseModel):
    """Patch: name and/or config. The template is immutable -- changing it
    changes what the rule IS, which is a new rule, not an edit."""

    model_config = ConfigDict(extra="forbid")

    name: str | None = Field(default=None, min_length=1, max_length=200)
    config: dict[str, Any] | None = None


class CustomRule(BaseModel):
    rule_id: str
    name: str
    slug: str
    template: str
    config: dict[str, Any]
    lookback_days: int
    created_at: str
    updated_at: str


class CustomRuleList(BaseModel):
    total: int
    items: list[CustomRule]


class SignalTemplate(BaseModel):
    """A fixed rule shape, with its config vocabulary for form generation."""

    id: str
    version: str
    description: str
    inputs: Literal["bars", "bars+fundamentals"]
    available_on_dataset: bool
    config_fields: dict[str, Any]


class SignalTemplateList(BaseModel):
    total: int
    items: list[SignalTemplate]


# --- Research: the company, the universe, the screen (docs/RESEARCH.md) -----


class FundamentalFact(BaseModel):
    """One filed number, with everything needed to judge whether to trust it.

    ``filed_at`` and ``days_stale`` are not decoration. They are the only
    columns that reveal a look-ahead: a naive join returns Caterpillar's
    quarter ending 2024-06-30 from a filing dated 2026-03-26, and nothing else
    in the row says so (docs/FUNDAMENTALS.md §2).
    """

    concept: str
    value: float
    period_start: str | None = None
    period_end: str
    filed_at: str
    days_stale: int
    #: Which period length this figure describes. A quarter's revenue and a
    #: year's are both "revenue", and a ratio built from the wrong one is off
    #: by roughly four.
    scope: Literal["instant", "quarter", "interim", "annual"] = "instant"
    #: ``filed_at < period_end``: 710 rows in the warehouse carry a filing date
    #: before the period they label. Surfaced rather than dropped -- discarding
    #: data for looking strange is how a dataset ends up clean and wrong.
    forward_dated: bool = False
    #: The row the point-in-time rule selects for this concept on the as-of
    #: date, so the inspector does not have to re-derive a choice already made.
    in_force: bool = True


class ConceptCoverage(BaseModel):
    concept: str
    instruments: int
    first_filed: str | None = None
    last_filed: str | None = None
    #: Which names have it. Enumerated so a coverage warning can be
    #: concept-exact rather than falling back to "has no fundamentals at all".
    symbols: list[str] = []


class FundamentalsCoverage(BaseModel):
    """What exists, before anything is run.

    64 of 644 instruments have no filings. A strategy with a fundamental filter
    over those names does not fail to find trades, it *cannot* trade, and the
    two are indistinguishable in a result -- so they are distinguished here,
    before the run (docs/FUNDAMENTALS.md §5.1).
    """

    instruments_total: int
    instruments_with_facts: int
    concepts: list[ConceptCoverage]
    symbols_with_facts: list[str] = []
    symbols_without_facts: list[str] = []


class CompanySignalCount(BaseModel):
    rule_name: str
    count: int
    last_date: str | None = None
    last_direction: Literal["bullish", "bearish"] | None = None


class CompanyOverview(BaseModel):
    """Everything filed about one name, as of a date.

    ``concepts_missing`` is carried rather than left to be inferred from a
    short ``facts`` list: a name that has never filed gross profit and one
    whose gross profit has not been refiled since 2019 produce the same absence
    on the page and are not the same fact.
    """

    symbol: str
    name: str
    exchange: str
    currency: str
    #: Blank on 607 of 644 catalogued names, and returned blank rather than
    #: invented -- a fabricated sector would license a peer comparison the
    #: catalogue cannot support (docs/RESEARCH.md §2).
    sector: str
    as_of: str
    first_bar: str | None = None
    last_bar: str | None = None
    last_close: float | None = None
    facts: list[FundamentalFact] = []
    concepts_available: list[str] = []
    concepts_missing: list[str] = []
    signals: list[CompanySignalCount] = []
    signal_total: int = 0


class TiingoProfile(BaseModel):
    """Tiingo's /meta snapshot for the company: reference data, refreshed on
    each fundamentals ingest, not a point-in-time history."""

    name: str | None = None
    #: Tiingo's sector and industry, derived from the SIC code -- a different
    #: scheme from the catalogue's own ``sector``, shown beside it, not over it.
    sector: str | None = None
    industry: str | None = None
    sic_code: int | None = None
    sic_sector: str | None = None
    sic_industry: str | None = None
    location: str | None = None
    #: What the company files in. Tiingo converts every figure to USD, so a
    #: value other than "usd" means the numbers went through an FX rate.
    reporting_currency: str | None = None
    is_adr: bool | None = None
    is_active: bool | None = None
    perma_ticker: str | None = None
    company_website: str | None = None
    sec_filing_website: str | None = None
    statement_last_updated: str | None = None
    daily_last_updated: str | None = None
    fetched_at: str | None = None


class DailyFundamentals(BaseModel):
    """One trading day of Tiingo's daily valuation metrics."""

    date: str
    market_cap: float | None = None
    enterprise_value: float | None = None
    pe_ratio: float | None = None
    pb_ratio: float | None = None
    peg_ratio_1y: float | None = None


class StatementRelease(BaseModel):
    """One as-reported release: a column of the statements grid."""

    #: The date the filing was posted to the SEC -- when it became knowable.
    filed_at: str
    fiscal_year: int | None = None
    #: 0 is the annual report, 1-4 the quarters.
    fiscal_quarter: int | None = None
    label: str


class StatementLine(BaseModel):
    """One Tiingo field across the releases, in the order of ``releases``."""

    statement: Literal["incomeStatement", "balanceSheet", "cashFlow", "overview"] | str
    code: str
    label: str
    description: str = ""
    #: "$", "%" (held as a fraction: 0.12 is 12%) or "" (a count or a ratio).
    units: str = ""
    #: Null where that release did not report the field.
    values: list[float | None] = []


class CompanyFundamentals(BaseModel):
    """Tiingo's fundamentals for one name, as they stood on ``as_of``."""

    symbol: str
    as_of: str
    source: Literal["tiingo"] = "tiingo"
    profile: TiingoProfile | None = None
    daily: list[DailyFundamentals] = []
    #: Newest first.
    releases: list[StatementRelease] = []
    lines: list[StatementLine] = []


ScreenMetric = Literal[
    "pe", "pb", "roe", "leverage", "net_margin", "gross_margin", "current_ratio",
    # Published by Tiingo rather than computed here (warehouse.VENDOR_METRICS).
    "market_cap", "enterprise_value", "pe_ratio", "pb_ratio", "peg_ratio_1y",
    "roe_reported", "roa_reported", "gross_margin_reported", "current_ratio_reported",
    "debt_equity_reported", "revenue_qoq", "eps_qoq", "piotroski_f_score",
]
"""The ratios a screen can constrain: computed from filed concepts, or as Tiingo publishes them.

The vocabulary lives here because the request has to validate against it;
which concepts each one needs, and how it is computed, live beside the rules
whose arithmetic it borrows (quantlab.storage.warehouse). A contract test holds
the two together.
"""


class ScreenMetricCoverage(BaseModel):
    """How much of the universe a metric could actually be computed for.

    Per metric, because coverage is not uniform: gross profit is filed by 237
    names against revenue's 376. A screen that silently returned the difference
    would read as "few companies qualified" when the truth is "most were never
    measured" (docs/RESEARCH.md §2).
    """

    metric: ScreenMetric
    measured: int
    universe: int
    requires: list[str]


class ScreenRow(BaseModel):
    symbol: str
    name: str
    #: Null where the inputs were not filed, or where a denominator was not
    #: positive -- distinct from a zero, and never sorted as one.
    values: dict[str, float | None] = {}


class ScreenResult(BaseModel):
    as_of: str
    universe: str
    universe_size: int
    rows: list[ScreenRow] = []
    coverage: list[ScreenMetricCoverage] = []
    sort_by: ScreenMetric | None = None
    #: Dropped for failing a constraint, as opposed to being unmeasured. The
    #: split is the whole point: one is a fact about companies, the other about
    #: the warehouse.
    excluded_by_constraint: int = 0
    excluded_unmeasured: int = 0


class UniverseSummary(BaseModel):
    name: str
    #: The snapshot's own capture date, not the date that was asked for.
    as_of: str
    size: int


class UniverseList(BaseModel):
    total: int
    items: list[UniverseSummary]


class UniverseMembers(BaseModel):
    name: str
    as_of: str
    symbols: list[str]


class UniversePublishRequest(BaseModel):
    name: str
    symbols: list[str]
    snapshot_date: str | None = None


# RunRequest and Run reference StrategyRequest, ExecutionConfigModel and
# ExecutionSummaryModel, which are defined below them. Rebuilding here resolves
# those forward references now rather than on first request.
RunRequest.model_rebuild()
Run.model_rebuild()
RunDetail.model_rebuild()
