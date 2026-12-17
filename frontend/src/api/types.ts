import type {
  Direction,
  Health,
  Model,
  ParamSpec,
  Run,
  RunDetail,
  RunPerformance,
  Trade,
} from './client';

/**
 * Hand-written types for the surfaces added by `docs/CONTRACT_V2.md`.
 *
 * `schema.d.ts` is generated from the OpenAPI document by `npm run gen:api`
 * and must not be hand-edited, so the identity, strategy and execution shapes
 * live here until the generator catches up. Everything below is declared as an
 * *extension* of the generated type it augments — `CatalogModel = Model & …` —
 * so the day the spec regenerates, deleting a line here is the whole migration
 * and nothing silently diverges in the meantime.
 *
 * The new fields are optional wherever the contract calls them additive: a run
 * recorded before the change carries no `execution`, and a backend that has not
 * shipped §2 yet answers `/models` without `roles`. The normalisers at the
 * bottom are what keep those two cases out of every component.
 */

// --- §1 Identity -----------------------------------------------------------

export interface AuthUser {
  id: string;
  email: string;
  created_at: string;
}

export interface AuthSession {
  user: AuthUser;
  token: string;
  /** ISO-8601. The server revokes on logout; this is only for display. */
  expires_at: string;
}

export interface Credentials {
  email: string;
  password: string;
}

/**
 * `/health` gains `auth_required`. It is optional here because a backend that
 * predates §1 does not send it, and the gate must fail *open* in that case —
 * the field is a disclosure about the API, not a permission check, and the
 * real enforcement is the 401 on every protected route.
 */
export type HealthV2 = Health & { auth_required?: boolean };

// --- §2 Signals ------------------------------------------------------------

export const SIGNAL_CATEGORIES = [
  'trend',
  'momentum',
  'mean_reversion',
  'volatility',
  'volume',
  'fundamental',
] as const;

export type SignalCategory = (typeof SIGNAL_CATEGORIES)[number];

export const STRATEGY_ROLES = ['entry', 'exit', 'filter'] as const;

export type StrategyRole = (typeof STRATEGY_ROLES)[number];

/**
 * A declared parameter, plus the unit it is expressed in.
 *
 * `unit` is the whole of the fundamentals parameter story: a P/E bound is a
 * ratio, an ROE floor is a percentage and a growth threshold is a percentage,
 * and a form that renders three bare number boxes will be typed into wrongly
 * (FUNDAMENTALS §6). It is optional and is never guessed from a parameter's
 * name — an undeclared unit renders as a plain number, because inferring
 * "margin" means a fraction and silently dividing the typed value by 100 is
 * the one failure mode worse than an unlabelled box.
 */
export type ParamSpecV2 = ParamSpec & { unit?: ParamUnit | string | null };

/** A registry entry with the §2 additions applied. */
export type CatalogModel = Omit<Model, 'parameters' | 'category'> & {
  parameters: ParamSpecV2[];
  category: SignalCategory | 'uncategorised';
  summary: string;
  roles: StrategyRole[];
  /**
   * The fundamental concepts this rule reads (FUNDAMENTALS §4).
   *
   * Empty for every technical rule, which is what makes it the honest test of
   * "is this a fundamental component?" — the category is presentation, this is
   * the data dependency, and it is what says which instruments can never trade.
   */
  requires_facts: string[];
  /**
   * Other instruments' series the rule reads — the macro gate's VIX.FRED and
   * HYSPREAD.FRED. Empty for every single-instrument rule.
   */
  requires_series: string[];
};

/** What `/models` may actually answer with while the backend is mid-flight. */
export type RawCatalogModel = Omit<Model, 'parameters' | 'category'> & {
  parameters: ParamSpecV2[];
  category?: CatalogModel['category'];
} & Partial<Omit<CatalogModel, keyof Model | 'category'>>;

export const CATEGORY_LABELS: Record<CatalogModel['category'], string> = {
  trend: 'Trend',
  momentum: 'Momentum',
  mean_reversion: 'Mean reversion',
  volatility: 'Volatility',
  volume: 'Volume',
  fundamental: 'Fundamentals',
  uncategorised: 'Uncategorised',
};

export const ROLE_LABELS: Record<StrategyRole, string> = {
  entry: 'Entry',
  exit: 'Exit',
  filter: 'Filter',
};

/** One line each, shown where a user first meets the word. */
export const ROLE_EXPLAINERS: Record<StrategyRole, string> = {
  entry: 'Opens a position when it fires.',
  exit: 'Closes an open position when it fires.',
  filter: 'Never opens or closes anything — it only permits entries while it is true.',
};

// --- §3 Strategies ---------------------------------------------------------

export const COMBINE_LOGICS = ['all', 'any', 'majority', 'weighted'] as const;

export type CombineLogic = (typeof COMBINE_LOGICS)[number];

export interface StrategyComponent {
  rule_name: string;
  /** Omitted means "the latest registered version". */
  rule_version?: string;
  parameters: Record<string, unknown>;
  role: StrategyRole;
  /** Only read by `weighted` logic. */
  weight?: number;
  /** Swap this component's bullish and bearish directions. */
  invert?: boolean;
}

export interface RankingSpec {
  feature: 'momentum_12_1' | 'high_52_week';
  entry_quantile: number;
  exit_quantile: number;
  require_uptrend: boolean;
}

export const RANKING_FEATURE_LABEL: Record<RankingSpec['feature'], string> = {
  momentum_12_1: '12–1 month momentum',
  high_52_week: 'proximity to the 52-week high',
};

/** A fraction as a percentage, to two decimals at most: 0.075 -> "7.5%". */
export function percent(fraction: number): string {
  const value = fraction * 100;
  return `${Number.isInteger(value) ? value : Number(value.toFixed(2))}%`;
}

/** One line for a ranked strategy, where a component strategy lists its rules. */
export function rankingLine(ranking: RankingSpec): string {
  return (
    `Top ${percent(1 - ranking.entry_quantile)} by ${RANKING_FEATURE_LABEL[ranking.feature]}, ` +
    `held while in the top ${percent(1 - ranking.exit_quantile)}` +
    (ranking.require_uptrend ? ', above SMA200' : '')
  );
}

/** The body of a create/replace, and the inline `strategy` on a run request. */
export interface StrategySpec {
  name: string;
  description?: string;
  components: StrategyComponent[];
  entry_logic: CombineLogic;
  exit_logic: CombineLogic;
  entry_threshold?: number;
  exit_threshold?: number;
  combine_window_days: number;
  execution?: ExecutionConfig;
  ranking?: RankingSpec | null;
}

/** A stored strategy: the spec plus the server's own columns. */
export type Strategy = StrategySpec & {
  id: string;
  /** Null in single-user mode, where requests bind to the built-in local user. */
  owner_id: string | null;
  created_at: string;
  updated_at: string;
  /**
   * The server's own read of the saved spec: legal but probably unintended
   * shapes, reported rather than refused. Optional because the contract does
   * not list it -- see the report accompanying this change.
   */
  warnings?: string[];
};

export interface StrategyList {
  total: number;
  items: Strategy[];
}

/**
 * A starter strategy, served by `GET /strategy-templates`.
 *
 * The same shape as a strategy spec plus a stable id, and deliberately not a
 * stored strategy: it has no owner and no timestamps because nobody owns it
 * until they save a copy.
 */
export type TemplateCollection = 'starter' | 'ai-quant-book' | 'systematic-trading';

export type StrategyTemplate = StrategySpec & {
  id: string;
  /** Which shelf it sits on. Absent from older backends: treated as a starter. */
  collection?: TemplateCollection;
};

export interface StrategyTemplateList {
  total: number;
  items: StrategyTemplate[];
}

// --- §4 Execution criteria -------------------------------------------------

export const POSITION_SIZING_MODES = [
  'equal_weight',
  'fixed_fraction',
  'fixed_notional',
  'volatility_target',
  'equal_active',
  'signal_strength',
  'signal_inverse_volatility',
] as const;

export type PositionSizing = (typeof POSITION_SIZING_MODES)[number];

/**
 * The shared-capital modes: they hold target weights across every open
 * position and rebalance them, so one new signal can resize the others. The
 * legacy modes size each position once, at entry, independently.
 */
export const ALLOCATION_SIZING_MODES = [
  'equal_active',
  'signal_strength',
  'signal_inverse_volatility',
] as const satisfies readonly PositionSizing[];

export type AllocationSizing = (typeof ALLOCATION_SIZING_MODES)[number];

export function isAllocationSizing(mode: PositionSizing): mode is AllocationSizing {
  return (ALLOCATION_SIZING_MODES as readonly PositionSizing[]).includes(mode);
}

/** An allocation mode, in the few words a chip has room for. */
export const ALLOCATION_SIZING_SHORT: Record<AllocationSizing, string> = {
  equal_active: 'equal active',
  signal_strength: 'signal strength',
  signal_inverse_volatility: 'strength ÷ volatility',
};

export const REBALANCE_FREQUENCIES = ['on_signal', 'daily', 'weekly', 'monthly'] as const;

export type RebalanceFrequency = (typeof REBALANCE_FREQUENCIES)[number];

export const REBALANCE_FREQUENCY_LABELS: Record<RebalanceFrequency, string> = {
  on_signal: 'When a signal changes',
  daily: 'Every session',
  weekly: 'Weekly (first session of the week)',
  monthly: 'Monthly (first session of the month)',
};

/**
 * The allocation-only fields, and what the backend resolves each to when left
 * unset under an allocation mode. A legacy mode refuses every one of them.
 */
export const ALLOCATION_FIELDS = [
  'target_exposure',
  'min_allocation_score',
  'rebalance_frequency',
  'rebalance_threshold',
  'max_turnover',
] as const;

export type AllocationField = (typeof ALLOCATION_FIELDS)[number];

export interface ResolvedAllocation {
  target_exposure: number;
  min_allocation_score: number;
  rebalance_frequency: RebalanceFrequency;
  rebalance_threshold: number;
  max_turnover: number | null;
}

export const ALLOCATION_DEFAULTS: ResolvedAllocation = {
  target_exposure: 1,
  min_allocation_score: 0,
  rebalance_frequency: 'on_signal',
  rebalance_threshold: 0,
  max_turnover: null,
};

/**
 * The allocation settings an allocation-mode config will actually run with:
 * each unset field replaced by its backend default, as
 * `ExecutionConfig.allocation()` resolves them.
 */
export function resolveAllocation(execution: {
  target_exposure?: number | null;
  min_allocation_score?: number | null;
  rebalance_frequency?: RebalanceFrequency | null;
  rebalance_threshold?: number | null;
  max_turnover?: number | null;
}): ResolvedAllocation {
  return {
    target_exposure: execution.target_exposure ?? ALLOCATION_DEFAULTS.target_exposure,
    min_allocation_score:
      execution.min_allocation_score ?? ALLOCATION_DEFAULTS.min_allocation_score,
    rebalance_frequency: execution.rebalance_frequency ?? ALLOCATION_DEFAULTS.rebalance_frequency,
    rebalance_threshold: execution.rebalance_threshold ?? ALLOCATION_DEFAULTS.rebalance_threshold,
    max_turnover: execution.max_turnover ?? ALLOCATION_DEFAULTS.max_turnover,
  };
}

export const FILL_TIMINGS = [
  'signal_close',
  'next_open',
  'next_close',
  'next_typical',
  'next_vwap',
] as const;

export type FillTiming = (typeof FILL_TIMINGS)[number];

/** Where a signal's order fills, named for a picker. */
export const FILL_TIMING_LABELS: Record<FillTiming, string> = {
  signal_close: 'Close of the signal bar',
  next_open: 'Next bar’s open',
  next_close: 'Next bar’s close',
  next_typical: 'Next bar’s typical price (≈VWAP)',
  next_vwap: 'Next session’s VWAP (minute bars)',
};

/** Why each fill timing is or is not a price you could have traded. */
export const FILL_TIMING_EXPLAINERS: Record<FillTiming, string> = {
  signal_close:
    'Fills at the close of the bar that produced the signal. Optimistic: in reality you cannot know the close until it has happened.',
  next_open:
    'Fills at the next bar’s open, which is the first price you could genuinely have traded. A signal on the final bar has no bar to fill on and is dropped.',
  next_close:
    'Fills at the next bar’s close, like a market-on-close order placed the day after the signal. A stop hit during that session wins over a queued exit.',
  next_typical:
    'Fills at the next bar’s (high + low + close) / 3, a stand-in for VWAP: an order worked through the session rather than at either extreme. Daily bars carry no volume profile, so it is not true VWAP.',
  next_vwap:
    'Fills at the next session’s volume-weighted average price, computed from its minute bars: what an order worked through the whole day would average. Needs Minute execution accuracy. A session without minute bars falls back to the typical price.',
};

/** The same, in the few words a result line has room for. */
export const FILL_TIMING_SHORT: Record<FillTiming, string> = {
  signal_close: 'fills at signal close',
  next_open: 'fills next open',
  next_close: 'fills next close',
  next_typical: 'fills next typical price',
  next_vwap: 'fills next VWAP',
};

/** Fill timings that need minute bars, and so Minute execution accuracy. */
export const MINUTE_ONLY_FILL_TIMINGS: readonly FillTiming[] = ['next_vwap'];

export const INTRADAY_RESOLUTIONS = ['daily', 'minute'] as const;

export type IntradayResolution = (typeof INTRADAY_RESOLUTIONS)[number];

export const INTRADAY_RESOLUTION_LABELS: Record<IntradayResolution, string> = {
  daily: 'Daily',
  minute: 'Minute',
};

/** What each accuracy level changes about the fills. */
export const INTRADAY_RESOLUTION_EXPLAINERS: Record<IntradayResolution, string> = {
  daily:
    'Every fill and stop is decided from the daily bar. When a stop and a target both sit inside one day’s range, the stop is assumed to have come first.',
  minute:
    'Minute bars decide which stop or target a session crossed first, and at what time, and enable VWAP fills. Opens and closes are still the official auction prices. Signals are daily either way; runs read more data and take longer.',
};

export const PRICE_ADJUSTMENTS = ['split_dividend', 'split', 'none'] as const;

export type PriceAdjustment = (typeof PRICE_ADJUSTMENTS)[number];

/** How splits and dividends are treated, named for a picker. */
export const PRICE_ADJUSTMENT_LABELS: Record<PriceAdjustment, string> = {
  split_dividend: 'Splits and dividends (total return)',
  split: 'Splits only (price return)',
  none: 'None — raw prices',
};

/** What each choice does to signals and to the book. */
export const PRICE_ADJUSTMENT_EXPLAINERS: Record<PriceAdjustment, string> = {
  split_dividend:
    'Signals read prices back-adjusted for splits and dividends, as of the run’s end date. Trades fill at prices that actually traded: a split multiplies the shares held, and a dividend is paid to a long (charged to a short) in cash on its ex-date.',
  split:
    'Signals read split-adjusted prices and a split multiplies the shares held. Dividends are ignored, so returns are price-only and an ex-date shows up as a small real drop.',
  none: 'Raw prices everywhere. A split reads as a crash — a 20-for-1 split looks like a 95% loss — and can trip stops and signals. Only for reproducing runs made before adjustment existed.',
};

export interface ExecutionConfig {
  initial_capital: number;

  position_sizing: PositionSizing;
  /** Fraction of equity | notional per trade | target annual vol. Mode-dependent. */
  sizing_value: number | null;
  max_positions: number | null;
  max_position_pct: number;

  fill_timing: FillTiming;
  commission_bps: number;
  slippage_bps: number;
  max_volume_participation: number | null;
  order_expiry_days: number;

  stop_loss_pct: number | null;
  take_profit_pct: number | null;
  trailing_stop_pct: number | null;
  atr_stop_multiple: number | null;
  atr_period: number;

  max_holding_days: number | null;
  min_holding_days: number;
  cooldown_days: number;

  allow_shorts: boolean;
  /** Annual borrow on short market value, in bps. Read only with allow_shorts. */
  borrow_cost_bps: number;
  /**
   * Splits and dividends. A run stored before it existed has none on the wire
   * and traded raw prices, so readers of a stored run treat a missing value as
   * 'none' (RunResultsView).
   */
  price_adjustment: PriceAdjustment;
  /** daily (default) or minute: see INTRADAY_RESOLUTION_EXPLAINERS. */
  intraday_resolution: IntradayResolution;
  /** The bars signals run on: '1d' (default) or intraday '1h' | '15m' | '5m'. */
  bar_frequency: '1d' | '1h' | '15m' | '5m';

  /*
   * Portfolio allocation (equal_active, signal_strength,
   * signal_inverse_volatility only). Absent or null means the backend's
   * default (ALLOCATION_DEFAULTS); a legacy mode must leave all five unset, so
   * DEFAULT_EXECUTION carries none of them and a legacy payload is unchanged.
   */
  /** Gross exposure the targets add up to, as a fraction of equity: (0, 1]. */
  target_exposure?: number | null;
  /** Signals scoring below this are not allocated to: [0, 1]. */
  min_allocation_score?: number | null;
  rebalance_frequency?: RebalanceFrequency | null;
  /** Skip a change smaller than this, in weight: [0, 1). */
  rebalance_threshold?: number | null;
  /** Most sum-of-|weight change| one rebalance may trade: (0, 2]. */
  max_turnover?: number | null;
}

/**
 * The contract's own defaults, §4, field for field. Typed as equal weight so a
 * spread of it still satisfies the generated (pre-allocation) run schema.
 */
export const DEFAULT_EXECUTION: ExecutionConfig & { position_sizing: 'equal_weight' } = {
  initial_capital: 100000,
  position_sizing: 'equal_weight',
  sizing_value: null,
  max_positions: null,
  max_position_pct: 1,
  fill_timing: 'next_open',
  commission_bps: 1,
  slippage_bps: 5,
  max_volume_participation: 0.01,
  order_expiry_days: 5,
  stop_loss_pct: null,
  take_profit_pct: null,
  trailing_stop_pct: null,
  atr_stop_multiple: null,
  atr_period: 14,
  max_holding_days: null,
  min_holding_days: 0,
  cooldown_days: 0,
  allow_shorts: false,
  borrow_cost_bps: 0,
  price_adjustment: 'split_dividend',
  intraday_resolution: 'daily',
  bar_frequency: '1d',
};

/** Which sizing modes read `sizing_value`, and what it means to each. */
export const SIZING_VALUE_MEANING: Partial<Record<PositionSizing, string>> = {
  fixed_fraction: 'Fraction of equity committed to each position (0.1 = 10%).',
  fixed_notional: 'Cash amount put into each position, regardless of equity.',
  volatility_target: 'Target annualised volatility; the size is scaled to hit it.',
};

// --- §5 Runs ---------------------------------------------------------------

export const EXIT_REASONS = [
  'signal',
  'stop_loss',
  'take_profit',
  'trailing_stop',
  'max_holding',
  'end_of_window',
  'rebalance',
] as const;

export type ExitReason = (typeof EXIT_REASONS)[number];

export const EXIT_REASON_LABELS: Record<ExitReason, string> = {
  signal: 'Signal',
  stop_loss: 'Stop loss',
  take_profit: 'Take profit',
  trailing_stop: 'Trailing stop',
  max_holding: 'Max holding',
  end_of_window: 'End of window',
  rebalance: 'Rebalance',
};

/**
 * What the engine did, including what it refused to do.
 *
 * The contract names four counters; the engine reports several more, and they
 * are the ones that matter most. A run whose entries were nearly all rejected
 * for want of a free slot, or because shorts were switched off, has not really
 * been tested — and without these it looks identical to a strategy that simply
 * signalled rarely. They are optional here because the contract does not list
 * them, so a backend at the documented shape still reads.
 */
export interface ExecutionSummary {
  orders?: number;
  fills?: number;
  rejected_no_cash?: number;
  dropped_no_bar?: number;
  total_commission?: number;
  total_slippage?: number;
  total_borrow?: number;
  /** Net dividend cash: received on longs, minus paid on shorts. */
  total_dividends?: number;
  splits_applied?: number;
  dividends_applied?: number;
  /** Protective exits placed by minute bars, and sessions that fell back to daily. */
  minute_resolved_exits?: number;
  minute_fallbacks?: number;
  volume_limited_fills?: number;
  expired_orders?: number;
  unfilled_orders?: number;
  requested_notional?: number;
  filled_notional?: number;
  unfilled_notional?: number;
  rejected_max_positions?: number;
  rejected_cooldown?: number;
  rejected_shorts_disabled?: number;
  /** Entry and exit both firing on one bar for one symbol. */
  contradictions?: number;
  /**
   * Entries suppressed by a shut gate, split by what shut it.
   *
   * FUNDAMENTALS §6: without the split, a strategy whose fundamental filter
   * excluded every name looks identical to one that simply never signalled.
   * Both are optional — a backend that does not count them renders nothing
   * rather than a fabricated zero.
   */
  gated_by_fundamental?: number;
  gated_by_technical?: number;
}

/** Per-trade detail gained in §5. Every field is additive and so optional. */
export type TradeV2 = Trade & {
  side?: 'long' | 'short';
  qty?: number;
  exit_reason?: ExitReason | null;
  pnl?: number | null;
  fees?: number | null;
  /** Dividend cash while held; negative on a short. Included in pnl. */
  dividends?: number | null;
  /** Exchange-local HH:MM of the exit, when minute bars placed it. */
  exit_time?: string | null;
};

export type RunPerformanceV2 = Omit<RunPerformance, 'trades'> & {
  trades: TradeV2[];
  costs?: { commission: number; slippage: number; borrow?: number; dividends?: number } | null;
  exit_reasons?: Partial<Record<ExitReason, number>> | null;
  /** Alpha/beta/R² against the run's own buy-and-hold; null when unmeasurable. */
  regression?: BenchmarkRegression | null;
};

/**
 * The strategy's daily returns regressed on its equal-weight benchmark's
 * (book L08). Computed by the backend; the browser only renders it.
 */
export interface BenchmarkRegression {
  /** Annualised, as a fraction. */
  alpha: number;
  beta: number;
  r_squared: number;
  correlation: number;
  tracking_error?: number | null;
  information_ratio?: number | null;
  observations: number;
}

/** Runs recorded before the change carry none of these — hence nullable. */
export type RunV2 = Run & {
  strategy?: Strategy | StrategySpec | null;
  execution?: ExecutionConfig | null;
  execution_summary?: ExecutionSummary | null;
  /** What the run's fundamental components could actually see (§5.1, §5.3). */
  fundamentals?: RunFundamentals | null;
};

/**
 * The fundamental half of a run's coverage, recorded by the run itself.
 *
 * Separate from `coverage` (which counts bars) because the two denominators
 * genuinely differ: an instrument can have sixteen years of prices and no
 * filings at all, and a run that reports only the first number is reporting
 * the wrong one for a strategy gated on the second.
 */
export interface RunFundamentals {
  instruments_requested: number;
  instruments_with_facts: number;
  /** The concepts the run loaded, from the rules' `requires_facts`. */
  concepts?: string[];
  /** The names that had no fact at all, and so could never trade. */
  symbols_without_facts?: string[];
  /** Fact lineage, the counterpart of the bar `ingest_run_ids` (§5.3). */
  ingest_run_ids?: string[];
}

/**
 * A run list carries the same additions as a run detail: the server serialises
 * one `Run` model for both. Typed separately from the generated `RunList`
 * because the generator still reflects the pre-strategy contract.
 */
export type RunListV2 = { total: number; items: RunV2[] };

/** The same additions on the detail read, which carries the signal list too. */
export type RunDetailV2 = RunDetail & Omit<RunV2, keyof Run>;

/** The §5 strategy-shaped run request. Legacy `model_name` is unchanged. */
export interface StrategyRunRequest {
  strategy_id?: string;
  strategy?: StrategySpec;
  execution?: ExecutionConfig;
  symbols: string[];
  start_date: string;
  end_date: string;
}

// --- Fundamentals (docs/FUNDAMENTALS.md) -----------------------------------

/**
 * The units a declared parameter can be expressed in.
 *
 * `fraction` and `percent` are deliberately two different things: a fraction
 * is 0.15 on the wire and 15% on the screen, a percent is 15 in both. Which
 * one a rule uses is the rule's business; getting it wrong by a factor of 100
 * is the exact failure the execution form already avoids for stops and
 * targets, and this is that mechanism made general.
 */
export const PARAM_UNITS = [
  'ratio',
  'percent',
  'fraction',
  'currency',
  'days',
  'quarters',
  'sigma',
  'count',
] as const;

export type ParamUnit = (typeof PARAM_UNITS)[number];

export interface UnitPresentation {
  /** Shown beside the field, in the same place the execution form puts USD. */
  suffix: string;
  /** One line under the field saying what the number means. */
  help: string;
  /**
   * Multiplier from the wire value to the displayed one.
   *
   * 100 for a fraction (0.15 → 15), 1 for everything else. Rendering is the
   * only thing that scales; what the draft holds and sends to the engine is
   * always the wire value.
   */
  scale: number;
  /** How the value reads inside the plain-English sentence. */
  inSentence: (display: string) => string;
}

export const UNIT_PRESENTATION: Record<ParamUnit, UnitPresentation> = {
  ratio: {
    suffix: '×',
    help: 'A ratio, not a percentage: 20 means twenty times.',
    scale: 1,
    inSentence: (value) => `${value}×`,
  },
  percent: {
    suffix: '%',
    help: 'A percentage, entered and stored as one: 15 means 15%.',
    scale: 1,
    inSentence: (value) => `${value}%`,
  },
  fraction: {
    suffix: '%',
    help: 'A percentage. Entered as 15, sent to the engine as 0.15.',
    scale: 100,
    inSentence: (value) => `${value}%`,
  },
  currency: {
    suffix: 'USD',
    help: 'A cash amount, in the reporting currency of the filing.',
    scale: 1,
    inSentence: (value) => `${value} USD`,
  },
  days: {
    suffix: 'days',
    help: 'Calendar days.',
    scale: 1,
    inSentence: (value) => `${value} days`,
  },
  quarters: {
    suffix: 'qtrs',
    help: 'Reported quarters, not bars.',
    scale: 1,
    inSentence: (value) => `${value} quarters`,
  },
  sigma: {
    suffix: 'σ',
    help: 'Standard deviations from the series’ own trend.',
    scale: 1,
    inSentence: (value) => `${value}σ`,
  },
  count: { suffix: '', help: 'A plain count.', scale: 1, inSentence: (value) => value },
};

export function unitOf(spec: ParamSpecV2): ParamUnit | null {
  const declared = spec.unit;
  return typeof declared === 'string' && (PARAM_UNITS as readonly string[]).includes(declared)
    ? (declared as ParamUnit)
    : null;
}

/**
 * One filed fact, as `GET /instruments/{symbol}/fundamentals?as_of=` serves it.
 *
 * `filed_at` is the only field that answers "when could I have known this?".
 * `period_end` answers "what period is this?", and answering the first with
 * the second is the mistake the whole feature exists to avoid (§2).
 *
 * `days_stale` arrives from the server. It is not recomputed here: a staleness
 * the browser derived from two dates it happened to have would be a second
 * implementation of the PIT rule, and the second one is the one that drifts.
 */
export interface FundamentalFact {
  concept: string;
  value: number;
  period_start: string | null;
  period_end: string;
  filed_at: string;
  days_stale: number;
  /** As filed: USD, shares, pure. Displayed, never converted. */
  unit?: string | null;
  /** The filing this row came from — what makes a restatement identifiable. */
  accession?: string | null;
  /**
   * Instant or duration — which one decides how the figure may be used.
   *
   * A balance-sheet figure is an instant and a P&L figure spans a period, and
   * mixing them is how a quarterly revenue ends up in an annual P/E, wrong by
   * four times (docs/FUNDAMENTALS.md §2).
   */
  scope?: string | null;
  /**
   * The row's period ends after the as-of date, though it was filed before it.
   *
   * Legitimate and rare — a filing can carry a forward-looking period — but it
   * has to be visible rather than silently averaged in with the rest.
   */
  forward_dated?: boolean;
  /**
   * The row the PIT rule selects for this concept on the as-of date.
   *
   * Sent by the server when it knows; when it is absent the inspector falls
   * back to the rule in §2 as an ordering (greatest `period_end`, then
   * greatest `filed_at`), which is a selection, not a calculation.
   */
  in_force?: boolean;
}

/** One concept's real coverage window, read from the warehouse (§5.2). */
export interface ConceptCoverage {
  concept: string;
  /** How many instruments have at least one fact for it. */
  instruments: number;
  first_filed: string | null;
  last_filed: string | null;
  /**
   * The instruments that have it, when the server is willing to enumerate
   * them. Present means the coverage warning can be concept-exact; absent
   * means it falls back to "has no fundamentals at all", and says so.
   */
  symbols?: string[];
}

/**
 * `GET /fundamentals/coverage`: what exists, before anything is run.
 *
 * The one figure this cannot do without is which names have nothing: 64 of
 * 644 instruments have no filings, and a strategy with a fundamental filter
 * over those names *cannot* trade rather than failing to find trades (§5.1).
 * The two are indistinguishable in a result, so they have to be distinguished
 * before the run.
 */
export interface FundamentalsCoverage {
  instruments_total: number;
  instruments_with_facts: number;
  concepts: ConceptCoverage[];
  /** Names with at least one fact of any concept. */
  symbols_with_facts?: string[];
  /** Names with none. Preferred over deriving it, when the server sends it. */
  symbols_without_facts?: string[];
}

// --- Normalisers -----------------------------------------------------------

/**
 * Fill in the §2 fields a pre-change backend does not send.
 *
 * The fallback for `roles` is entry+exit rather than all three: claiming a
 * rule can be used as a filter when the server never said so would let the
 * builder assemble a strategy the server then rejects, and a rejection after
 * the fact is a worse answer than a narrower catalogue.
 */
export function asCatalogModel(model: RawCatalogModel): CatalogModel {
  const roles = (model.roles ?? []).filter((role): role is StrategyRole =>
    (STRATEGY_ROLES as readonly string[]).includes(role),
  );
  return {
    ...model,
    category: model.category ?? 'uncategorised',
    summary: model.summary ?? model.direction_semantics,
    roles: roles.length > 0 ? roles : ['entry', 'exit'],
    // No fallback guess: a rule that declares nothing reads no facts, and
    // claiming otherwise would put a coverage warning on a strategy that has
    // no fundamental component in it.
    requires_facts: (model.requires_facts ?? []).filter(
      (concept): concept is string => typeof concept === 'string',
    ),
    requires_series: (model.requires_series ?? []).filter(
      (series): series is string => typeof series === 'string',
    ),
  };
}

/** Merge a partial execution config onto the contract's declared defaults. */
export function withExecutionDefaults(partial?: Partial<ExecutionConfig> | null): ExecutionConfig {
  return { ...DEFAULT_EXECUTION, ...(partial ?? {}) };
}

// --- Research: the company, and the universe (docs/RESEARCH.md) -------------

/** One rule's firing history against a single name. */
export interface CompanySignalCount {
  rule_name: string;
  count: number;
  last_date: string | null;
  last_direction: Direction | null;
}

/**
 * `GET /instruments/{symbol}/overview`: everything filed about one name.
 *
 * The object the destination was missing (docs/RESEARCH.md §1c). It is a
 * composition rather than a new source: prices, point-in-time facts and signal
 * counts each already exist, and were reachable only by stumbling onto a
 * signal row that happened to name the company.
 *
 * `concepts_missing` is carried explicitly rather than left to be derived from
 * a short `facts` array. A name with no `gross_profit` and a name whose
 * `gross_profit` has not been filed since 2019 are different facts, and only
 * the first is a coverage hole.
 */
export interface CompanyOverview {
  symbol: string;
  name: string;
  exchange: string;
  currency: string;
  /** Blank for 607 of 644 catalogued names — render only when non-empty. */
  sector: string;
  /** The date the facts below were resolved as of. */
  as_of: string;
  first_bar: string | null;
  last_bar: string | null;
  last_close: number | null;
  /** Already point-in-time resolved by the server; do not re-select. */
  facts: FundamentalFact[];
  concepts_available: string[];
  concepts_missing: string[];
  signals: CompanySignalCount[];
  signal_total: number;
}

/**
 * The ratios a screen can constrain.
 *
 * The first seven are computed here from filed concepts, by the same arithmetic
 * the fundamental rules gate on. The rest are published by Tiingo — daily
 * valuation and quarterly overview ratios — and screened as published; their
 * coverage `requires` reads `tiingo:<dataCode>`.
 */
export const SCREEN_METRICS = [
  'pe',
  'pb',
  'roe',
  'leverage',
  'net_margin',
  'gross_margin',
  'current_ratio',
  'market_cap',
  'enterprise_value',
  'pe_ratio',
  'pb_ratio',
  'peg_ratio_1y',
  'roe_reported',
  'roa_reported',
  'gross_margin_reported',
  'current_ratio_reported',
  'debt_equity_reported',
  'revenue_qoq',
  'eps_qoq',
  'piotroski_f_score',
] as const;

export type ScreenMetric = (typeof SCREEN_METRICS)[number];

export interface ScreenConstraint {
  metric: ScreenMetric;
  min?: number | null;
  max?: number | null;
}

/**
 * How much of the universe a metric could actually be computed for.
 *
 * Sent per metric because coverage is not uniform: gross margin is filed by
 * 237 names against revenue's 376 (docs/RESEARCH.md §2). A screen that
 * silently returned the difference would read as "few companies qualified"
 * when the truth is "most were never measured".
 */
export interface ScreenMetricCoverage {
  metric: ScreenMetric;
  measured: number;
  universe: number;
  requires: string[];
}

export interface ScreenRow {
  symbol: string;
  name: string;
  /** Null where the inputs were not filed — distinct from a zero. */
  values: Partial<Record<ScreenMetric, number | null>>;
}

export interface ScreenResult {
  as_of: string;
  universe: string;
  universe_size: number;
  rows: ScreenRow[];
  coverage: ScreenMetricCoverage[];
  sort_by: ScreenMetric | null;
  /** Names dropped for failing a constraint, as opposed to being unmeasured. */
  excluded_by_constraint: number;
  /** Names dropped because a constrained metric could not be computed. */
  excluded_unmeasured: number;
}

// --- Tiingo fundamentals for one company -------------------------------------

/** Tiingo's /meta snapshot: reference data, refreshed each ingest, not history. */
export interface TiingoProfile {
  name?: string | null;
  /** Tiingo's SIC-derived sector, shown beside the catalogue's, never over it. */
  sector?: string | null;
  industry?: string | null;
  sic_code?: number | null;
  sic_sector?: string | null;
  sic_industry?: string | null;
  location?: string | null;
  /** Anything but "usd" means Tiingo converted the figures through an FX rate. */
  reporting_currency?: string | null;
  is_adr?: boolean | null;
  is_active?: boolean | null;
  perma_ticker?: string | null;
  company_website?: string | null;
  sec_filing_website?: string | null;
  statement_last_updated?: string | null;
  daily_last_updated?: string | null;
  fetched_at?: string | null;
}

export interface DailyFundamentals {
  date: string;
  market_cap?: number | null;
  enterprise_value?: number | null;
  pe_ratio?: number | null;
  pb_ratio?: number | null;
  peg_ratio_1y?: number | null;
}

export type DailyMetric = Exclude<keyof DailyFundamentals, 'date'>;

export interface StatementRelease {
  /** When the filing was posted to the SEC: when it became knowable. */
  filed_at: string;
  fiscal_year?: number | null;
  /** 0 is the annual report, 1–4 the quarters. */
  fiscal_quarter?: number | null;
  label: string;
}

export type StatementType = 'incomeStatement' | 'balanceSheet' | 'cashFlow' | 'overview';

export interface StatementLine {
  statement: StatementType | string;
  /** Tiingo's dataCode, e.g. `netinc`. */
  code: string;
  label: string;
  description?: string;
  /** "$", "%" (held as a fraction: 0.12 is 12%) or "" (a count or a ratio). */
  units?: string;
  /** One per release, in the order of `releases`; null where not reported. */
  values: (number | null)[];
}

export interface CompanyFundamentals {
  symbol: string;
  as_of: string;
  source?: 'tiingo';
  profile?: TiingoProfile | null;
  daily: DailyFundamentals[];
  /** Newest first. */
  releases: StatementRelease[];
  lines: StatementLine[];
}
