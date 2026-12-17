import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as apiClient from '../../src/api/client';
import type { Instrument } from '../../src/api/client';
import type { CombineLogic, ExecutionConfig, RankingSpec, StrategySpec } from '../../src/api/types';
import { DEFAULT_EXECUTION } from '../../src/api/types';
import { RunsProvider } from '../../src/runs/RunsContext';
import { StrategyBuilder } from '../../src/strategies/StrategyBuilder';
import {
  allocationBlockers,
  canFillRole,
  componentFor,
  describeAllocation,
  describeStrategy,
  draftBlockers,
  draftToSpec,
  draftWarnings,
  emptyDraft,
  roleRefusal,
  specToDraft,
} from '../../src/strategies/strategyModel';
import { templateToDraft } from '../../src/strategies/templates';
import { adxFilter, catalog, macdCrossover, rsiThreshold, templates } from './fixtures';

vi.mock('../../src/api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof apiClient>();
  return {
    ...actual,
    listModels: vi.fn(),
    listRuns: vi.fn(),
    listStrategies: vi.fn(),
    listStrategyTemplates: vi.fn(),
    createStrategy: vi.fn(),
    replaceStrategy: vi.fn(),
    deleteStrategy: vi.fn(),
    createStrategyRun: vi.fn(),
    getRun: vi.fn(),
    getPrices: vi.fn(),
  };
});

const instruments = [
  { symbol: 'ZZTRND', name: 'Trend Co', currency: 'USD', regime_profile: 'trending' },
  { symbol: 'ZZMEAN', name: 'Mean Co', currency: 'USD', regime_profile: 'mean_reverting' },
] as unknown as Instrument[];

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(apiClient.listModels).mockResolvedValue({ total: catalog.length, items: catalog });
  vi.mocked(apiClient.listRuns).mockResolvedValue({ total: 0, items: [] });
  vi.mocked(apiClient.listStrategies).mockResolvedValue({ total: 0, items: [] });
  vi.mocked(apiClient.listStrategyTemplates).mockResolvedValue({
    total: templates.length,
    items: templates,
  });
  vi.mocked(apiClient.getPrices).mockResolvedValue({
    total: 1,
    items: [
      { symbol: 'ZZTRND', date: '2024-12-31', open: 10, high: 11, low: 9, close: 10.5, volume: 1 },
    ],
  });
});

async function openBuilder() {
  const person = userEvent.setup();
  render(
    <RunsProvider>
      <StrategyBuilder instruments={instruments} />
    </RunsProvider>,
  );
  await screen.findByTestId('signal-catalogue');
  return person;
}

/** The library shows one list at a time: Mine, Templates or Signals. */
async function showList(
  person: ReturnType<typeof userEvent.setup>,
  list: 'Mine' | 'Templates' | 'Signals',
) {
  await person.click(screen.getByRole('tab', { name: new RegExp(`^${list}`) }));
}

function addFrom(name: string, role: 'Entry' | 'Exit' | 'Filter') {
  const card = screen.getByTestId(`signal-card-${name}`);
  return within(card).getByRole('button', { name: role });
}

// --- The pure core ---------------------------------------------------------

describe('role enforcement', () => {
  it('reads what a rule advertises rather than assuming every rule can do everything', () => {
    expect(canFillRole(rsiThreshold, 'entry')).toBe(true);
    expect(canFillRole(adxFilter, 'filter')).toBe(true);
    expect(canFillRole(adxFilter, 'entry')).toBe(false);
    expect(canFillRole(adxFilter, 'exit')).toBe(false);
  });

  it('explains a filter-only rule in terms of what it is, not what it lacks', () => {
    const refusal = roleRefusal(adxFilter, 'entry');

    expect(refusal).toMatch(/market state/i);
    expect(refusal).toMatch(/cannot open a position/i);
    expect(refusal).toMatch(/add it as a filter/i);
    // A role the rule does support is never refused.
    expect(roleRefusal(adxFilter, 'filter')).toBeNull();
  });
});

describe('the plain-English summary', () => {
  const draftWith = (...components: ReturnType<typeof componentFor>[]) => ({
    ...emptyDraft('Test'),
    components,
  });

  it('says so plainly when nothing can open a position yet', () => {
    expect(describeStrategy(emptyDraft(), catalog)).toMatch(/nothing opens a position yet/i);
  });

  it('names the entry, its parameters, and the filter that gates it', () => {
    const draft = draftWith(componentFor(rsiThreshold, 'entry'), componentFor(adxFilter, 'filter'));

    const sentence = describeStrategy(draft, catalog);

    expect(sentence).toMatch(
      /Enter when RSI crossing out of its oversold band \(period 14, oversold 30\)/,
    );
    expect(sentence).toMatch(/while ADX above its threshold.*holds/);
    expect(sentence).toMatch(/Long only/);
  });

  it('spells out the combination rule when there is more than one entry', () => {
    const draft = {
      ...draftWith(componentFor(rsiThreshold, 'entry'), componentFor(macdCrossover, 'entry')),
      entry_logic: 'any' as const,
    };

    expect(describeStrategy(draft, catalog)).toMatch(/Enter when ANY of .* or .* fires/);
  });

  it('reads the weighted case as weights, because that is what will be evaluated', () => {
    const entry = { ...componentFor(rsiThreshold, 'entry'), weight: 2 };
    const draft = {
      ...draftWith(entry, componentFor(macdCrossover, 'entry')),
      entry_logic: 'weighted' as const,
      entry_threshold: 1.5,
    };

    const sentence = describeStrategy(draft, catalog);

    expect(sentence).toMatch(/worth 1\.5 or more in total/);
    expect(sentence).toMatch(/×2/);
  });

  it('turns the execution criteria into the exit half of the sentence', () => {
    const draft = {
      ...draftWith(componentFor(rsiThreshold, 'entry')),
      execution: {
        ...emptyDraft().execution,
        stop_loss_pct: 0.05,
        take_profit_pct: 0.1,
        allow_shorts: true,
      },
    };

    const sentence = describeStrategy(draft, catalog);

    expect(sentence).toMatch(/Exit on a 5% stop or a 10% target/);
    expect(sentence).toMatch(/bearish entry opens a short/i);
  });

  it('states the agreement window only when it is wider than one bar', () => {
    const base = draftWith(componentFor(rsiThreshold, 'entry'));

    expect(describeStrategy(base, catalog)).not.toMatch(/bars of each other/);
    expect(describeStrategy({ ...base, combine_window_days: 3 }, catalog)).toMatch(
      /within 3 bars of each other/,
    );
  });
});

describe('cross-sectional ranking in the draft', () => {
  const ranking: RankingSpec = {
    feature: 'momentum_12_1',
    entry_quantile: 0.9,
    exit_quantile: 0.8,
    require_uptrend: true,
  };
  const rankedDraft = () => ({
    ...emptyDraft('Ranked'),
    ranking: { ...ranking },
    execution: {
      ...DEFAULT_EXECUTION,
      position_sizing: 'equal_active' as const,
      rebalance_frequency: 'monthly' as const,
    },
  });

  it('round-trips ranking and keeps an ordinary draft explicitly non-ranking', () => {
    const spec = draftToSpec(rankedDraft(), catalog);

    expect(spec.components).toEqual([]);
    expect(spec.ranking).toEqual(ranking);
    expect(specToDraft(spec, catalog).ranking).toEqual(ranking);
    expect(emptyDraft().ranking).toBeNull();
    expect(draftToSpec(emptyDraft(), catalog).ranking).toBeNull();
    expect(specToDraft(draftToSpec(emptyDraft(), catalog), catalog).ranking).toBeNull();
  });

  it('allows an empty, valid ranking strategy and enforces its quantile ordering', () => {
    expect(draftBlockers(rankedDraft())).toEqual([]);

    for (const patch of [
      { entry_quantile: 0 },
      { entry_quantile: 1 },
      { exit_quantile: 0 },
      { exit_quantile: 0.9 },
      { exit_quantile: 0.95 },
      { entry_quantile: Number.NaN },
    ]) {
      const draft = { ...rankedDraft(), ranking: { ...ranking, ...patch } };
      expect(draftBlockers(draft).join(' '), JSON.stringify(patch)).toMatch(
        /0 < exit quantile < entry quantile < 1/,
      );
    }
    expect(
      draftBlockers({ ...rankedDraft(), components: [componentFor(rsiThreshold, 'entry')] }).join(
        ' ',
      ),
    ).toMatch(/instead of rule components/);
  });

  it('enforces daily, long-only, allocated, monthly execution for ranking', () => {
    for (const [execution, message] of [
      [{ bar_frequency: '1h' as const }, /daily bars/],
      [{ allow_shorts: true }, /long-only/],
      [{ position_sizing: 'equal_weight' as const }, /allocation sizing/],
      [{ rebalance_frequency: 'weekly' as const }, /monthly rebalancing/],
      [{ rebalance_frequency: null }, /monthly rebalancing/],
      [{ min_holding_days: 5 }, /minimum holding period/],
    ] as const) {
      const draft = {
        ...rankedDraft(),
        execution: { ...rankedDraft().execution, ...execution },
      };
      expect(draftBlockers(draft).join(' ')).toMatch(message);
    }
  });

  it('rejects stale weighted logic and describes the ranking percentile as the score', () => {
    expect(draftBlockers({ ...rankedDraft(), entry_logic: 'weighted' }).join(' ')).toMatch(
      /no components to combine/,
    );
    expect(draftBlockers({ ...rankedDraft(), exit_logic: 'weighted' }).join(' ')).toMatch(
      /no components to combine/,
    );

    for (const position_sizing of ['signal_strength', 'signal_inverse_volatility'] as const) {
      expect(describeAllocation({ ...rankedDraft().execution, position_sizing }, true)).toMatch(
        /signal strength \(the cross-sectional percentile\)/,
      );
    }
  });

  it('describes monthly entry, retention, feature and the optional SMA200 gate', () => {
    const sentence = describeStrategy(rankedDraft(), catalog);

    expect(sentence).toMatch(/Each month, enter the top 10%/);
    expect(sentence).toMatch(/12–1 month momentum/);
    expect(sentence).toMatch(/remain in the top 20%/);
    expect(sentence).toMatch(/SMA200/);
    expect(sentence).not.toMatch(/Nothing (opens|closes) a position/);
    expect(draftWarnings(rankedDraft())).toEqual([]);
    const stopped = {
      ...rankedDraft(),
      execution: { ...rankedDraft().execution, stop_loss_pct: 0.1 },
    };
    expect(draftWarnings(stopped).join(' ')).toMatch(/bought back/);

    const withoutGate = {
      ...rankedDraft(),
      ranking: { ...ranking, feature: 'high_52_week' as const, require_uptrend: false },
    };
    expect(describeStrategy(withoutGate, catalog)).toMatch(/52-week high/);
    expect(describeStrategy(withoutGate, catalog)).not.toMatch(/SMA200/);
  });

  it('preserves ranking when loading a template', () => {
    const template = {
      ...templates[0],
      components: [],
      ranking,
      execution: rankedDraft().execution,
    };

    expect(templateToDraft(template, catalog).draft.ranking).toEqual(ranking);
  });
});

describe('portfolio allocation in the draft', () => {
  const twoEntries = (execution: Partial<ExecutionConfig>, logic: CombineLogic = 'any') => ({
    ...emptyDraft('Test'),
    components: [
      { ...componentFor(rsiThreshold, 'entry'), weight: 2 },
      componentFor(macdCrossover, 'entry'),
    ],
    entry_logic: logic,
    execution: { ...DEFAULT_EXECUTION, ...execution },
  });

  it('reads the allocation as English, and says nothing for independent sizing', () => {
    expect(describeAllocation(DEFAULT_EXECUTION)).toBeNull();
    expect(
      describeAllocation({
        ...DEFAULT_EXECUTION,
        position_sizing: 'fixed_fraction',
        sizing_value: 0.1,
      }),
    ).toBeNull();

    expect(describeAllocation({ ...DEFAULT_EXECUTION, position_sizing: 'equal_active' })).toBe(
      'Shares 100% of the book equally across every active signal, rebalancing open positions whenever a signal opens, changes or closes — so one signal can resize the other positions.',
    );

    const sentence = describeAllocation({
      ...DEFAULT_EXECUTION,
      position_sizing: 'signal_inverse_volatility',
      max_positions: 5,
      max_position_pct: 0.25,
      atr_period: 20,
      target_exposure: 0.9,
      min_allocation_score: 0.5,
      rebalance_frequency: 'monthly',
      rebalance_threshold: 0.02,
      max_turnover: 0.5,
    });
    expect(sentence).toMatch(
      /Shares 90% of the book across at most 5 active signals \(strongest first, ties by symbol\)/,
    );
    expect(sentence).toMatch(
      /signal strength \(the share of entry components that agree\) divided by trailing 20-bar volatility/,
    );
    expect(sentence).toMatch(/at most 25% in any one name/);
    expect(sentence).toMatch(/ignoring signals scoring below 50%/);
    expect(sentence).toMatch(/on the first session of each month, skipping drifts under 2%/);
    expect(sentence).toMatch(/at most 50% turnover at a time/);

    const draft = twoEntries({ position_sizing: 'signal_strength' });
    expect(describeStrategy(draft, catalog)).toMatch(/in proportion to signal strength/);
  });

  it('refuses the combinations the engine refuses, at its ranges', () => {
    // Allocation fields under an independent mode.
    expect(allocationBlockers({ ...DEFAULT_EXECUTION, target_exposure: 0.5 })).toEqual([
      expect.stringMatching(/Target exposure only applies to portfolio allocation sizing/),
    ]);
    expect(
      allocationBlockers({
        ...DEFAULT_EXECUTION,
        rebalance_frequency: 'weekly',
        max_turnover: 1,
      })[0],
    ).toMatch(/Rebalance and Max turnover only apply/);
    // Null is unset, under every mode.
    expect(allocationBlockers({ ...DEFAULT_EXECUTION, target_exposure: null })).toEqual([]);

    const allocated = { ...DEFAULT_EXECUTION, position_sizing: 'signal_strength' as const };
    expect(allocationBlockers(allocated)).toEqual([]);
    expect(allocationBlockers({ ...allocated, sizing_value: 0.1 })[0]).toMatch(/no sizing value/);

    // The edges C1 accepts.
    expect(
      allocationBlockers({
        ...allocated,
        target_exposure: 1,
        min_allocation_score: 1,
        rebalance_threshold: 0,
        max_turnover: 2,
      }),
    ).toEqual([]);
    expect(
      allocationBlockers({ ...allocated, min_allocation_score: 0, rebalance_threshold: 0.99 }),
    ).toEqual([]);

    // And just past them.
    for (const [patch, message] of [
      [{ target_exposure: 0 }, /Target exposure/],
      [{ target_exposure: 1.01 }, /Target exposure/],
      [{ min_allocation_score: -0.1 }, /Min allocation score/],
      [{ min_allocation_score: 1.5 }, /Min allocation score/],
      [{ rebalance_threshold: 1 }, /Rebalance threshold/],
      [{ max_turnover: 0 }, /Max turnover/],
      [{ max_turnover: 2.5 }, /Max turnover/],
      [{ position_sizing: 'signal_inverse_volatility', atr_period: 1 }, /Volatility lookback/],
    ] as const) {
      expect(allocationBlockers({ ...allocated, ...patch }), JSON.stringify(patch)).toEqual([
        expect.stringMatching(message),
      ]);
    }
  });

  it('warns when every signal will score the same, so strength cannot differ', () => {
    const single = {
      ...emptyDraft('Test'),
      components: [componentFor(rsiThreshold, 'entry'), componentFor(macdCrossover, 'exit')],
      execution: { ...DEFAULT_EXECUTION, position_sizing: 'signal_strength' as const },
    };
    expect(draftWarnings(single).join(' ')).toMatch(/exactly like equal active weight/);
    expect(
      draftWarnings(twoEntries({ position_sizing: 'signal_strength' }, 'all')).join(' '),
    ).toMatch(/ALL must agree/);
    // A weighted threshold that needs every weight is ALL by another name.
    const needsAll = {
      ...twoEntries({ position_sizing: 'signal_strength' }, 'weighted'),
      entry_threshold: 3,
    };
    expect(draftWarnings(needsAll).join(' ')).toMatch(/scores 100%/);
    const needsOne = { ...needsAll, entry_threshold: 1 };
    expect(draftWarnings(needsOne).join(' ')).not.toMatch(/scores 100%/);
    expect(draftWarnings(twoEntries({ position_sizing: 'signal_strength' }, 'any'))).toEqual([
      expect.stringMatching(/No exit signal/),
    ]);
  });

  it('never lets a hidden weight tilt the allocation score', () => {
    const legacy = draftToSpec(twoEntries({}), catalog);
    expect(legacy.components.map((component) => component.weight)).toEqual([undefined, undefined]);
    expect(legacy.execution).toEqual(DEFAULT_EXECUTION);

    // The weight 2 is not on screen under ANY logic, so it is not sent.
    const allocated = draftToSpec(
      twoEntries({ position_sizing: 'signal_strength', target_exposure: 0.8 }),
      catalog,
    );
    expect(allocated.components.map((component) => component.weight)).toEqual([
      undefined,
      undefined,
    ]);
    const weighted = draftToSpec(
      twoEntries({ position_sizing: 'signal_strength' }, 'weighted'),
      catalog,
    );
    expect(weighted.components.map((component) => component.weight)).toEqual([2, 1]);
    expect(allocated.execution).toMatchObject({
      position_sizing: 'signal_strength',
      target_exposure: 0.8,
    });
  });

  it('round-trips a saved allocation strategy, and an old one keeps its mode', () => {
    const saved: StrategySpec = {
      ...draftToSpec(twoEntries({}), catalog),
      execution: {
        ...DEFAULT_EXECUTION,
        position_sizing: 'signal_inverse_volatility',
        rebalance_frequency: 'weekly',
        max_turnover: 0.4,
      },
    };
    expect(specToDraft(saved, catalog).execution).toMatchObject({
      position_sizing: 'signal_inverse_volatility',
      rebalance_frequency: 'weekly',
      max_turnover: 0.4,
    });

    const old = {
      ...saved,
      execution: {
        ...DEFAULT_EXECUTION,
        position_sizing: 'fixed_fraction' as const,
        sizing_value: 0.1,
      },
    };
    const draft = specToDraft(old, catalog);
    expect(draft.execution).toEqual(old.execution);
    expect(draftBlockers(draft)).toEqual([]);
  });
});

// --- The screen ------------------------------------------------------------

describe('StrategyBuilder', () => {
  it('groups the catalogue by the category the registry reports', async () => {
    await openBuilder();

    expect(screen.getByRole('region', { name: 'Mean reversion' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Momentum' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Trend' })).toBeInTheDocument();
  });

  it('refuses a filter-only rule as an entry and says why, instead of going quiet', async () => {
    const person = await openBuilder();

    await person.click(addFrom('adx-trend-filter', 'Entry'));

    const refusal = await screen.findByTestId('role-refusal-adx-trend-filter');
    expect(refusal).toHaveAttribute('role', 'alert');
    expect(refusal).toHaveTextContent(/cannot open a position/i);
    // Nothing was added: the strategy is still empty.
    expect(screen.getByTestId('builder-no-components')).toBeInTheDocument();
  });

  it('marks the unsupported role as unavailable on the control itself', async () => {
    await openBuilder();

    const card = screen.getByTestId('signal-card-adx-trend-filter');
    expect(within(card).getByRole('button', { name: 'Entry' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    // Still focusable and still clickable — that is how the refusal gets said.
    expect(within(card).getByRole('button', { name: 'Entry' })).toBeEnabled();
    expect(within(card).getByRole('button', { name: 'Filter' })).not.toHaveAttribute(
      'aria-disabled',
    );
  });

  it('accepts the same rule in the role it does advertise', async () => {
    const person = await openBuilder();

    await person.click(addFrom('adx-trend-filter', 'Filter'));

    expect(screen.getByTestId('component-adx-trend-filter-filter')).toBeInTheDocument();
    expect(screen.queryByTestId('builder-no-components')).not.toBeInTheDocument();
  });

  it('rewrites the plain-English summary as the strategy is assembled', async () => {
    const person = await openBuilder();

    // Nothing built, nothing to summarise: the sentence appears with the
    // first component rather than describing an empty strategy.
    expect(screen.queryByTestId('strategy-summary')).not.toBeInTheDocument();

    await person.click(addFrom('rsi-threshold', 'Entry'));
    expect(screen.getByTestId('strategy-summary')).toHaveTextContent(
      /Enter when RSI crossing out of its oversold band \(period 14, oversold 30\)/,
    );

    await person.click(addFrom('adx-trend-filter', 'Filter'));
    expect(screen.getByTestId('strategy-summary')).toHaveTextContent(/while ADX above/);

    // And it follows a parameter edit, not just the component list.
    const period = screen.getByLabelText('period for rsi-threshold');
    await person.clear(period);
    await person.type(period, '7');
    expect(screen.getByTestId('strategy-summary')).toHaveTextContent(/period 7/);
  });

  it('warns about a strategy with no exit rather than blocking it', async () => {
    const person = await openBuilder();

    await person.click(addFrom('rsi-threshold', 'Entry'));

    const warnings = screen.getByTestId('strategy-warnings');
    expect(warnings).toHaveTextContent(/no exit signal/i);
    // Warned, not blocked: §3 says this shape is legal.
    expect(screen.getByRole('button', { name: /save strategy/i })).toBeEnabled();
  });

  it('shows per-component weights only once the logic is weighted', async () => {
    const person = await openBuilder();
    await person.click(addFrom('rsi-threshold', 'Entry'));

    expect(screen.queryByLabelText(/weight for rsi-threshold/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/entry threshold/i)).not.toBeInTheDocument();

    await person.selectOptions(screen.getByLabelText(/entry logic/i), 'weighted');

    expect(screen.getByLabelText(/weight for rsi-threshold/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/entry threshold/i)).toBeInTheDocument();
  });

  it('offers the templates the server serves, not a list of its own', async () => {
    const person = await openBuilder();
    await showList(person, 'Templates');

    const list = await screen.findByTestId('template-list');
    expect(apiClient.listStrategyTemplates).toHaveBeenCalledTimes(1);
    // Server order, server names, server prose.
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((row) => row.textContent?.slice(0, 20)),
    ).toEqual([
      expect.stringContaining('RSI mean reversion'),
      expect.stringContaining('MACD trend'),
      expect.stringContaining('Donchian'),
      expect.stringContaining('Dual-confirmation'),
    ]);
  });

  it('shelves the AI Quant Book presets apart from the starters, with their caveat', async () => {
    vi.mocked(apiClient.listStrategyTemplates).mockResolvedValue({
      total: templates.length + 1,
      items: [
        ...templates,
        {
          ...templates[0],
          id: 'regime-trend',
          name: 'S1 · Regime-gated trend following',
          collection: 'ai-quant-book',
        },
      ],
    });
    const person = await openBuilder();
    await showList(person, 'Templates');

    const starters = await screen.findByTestId('template-shelf-starter');
    const book = screen.getByTestId('template-shelf-ai-quant-book');
    expect(within(starters).getAllByRole('listitem')).toHaveLength(templates.length);
    expect(within(book).getAllByRole('listitem')).toHaveLength(1);
    expect(book).toHaveTextContent('S1 · Regime-gated trend following');
    // The split caveat travels with the presets that span the most of them.
    expect(book).toHaveTextContent(/split/i);
  });

  it('shelves the Systematic Trading candidates with a research-only note', async () => {
    vi.mocked(apiClient.listStrategyTemplates).mockResolvedValue({
      total: templates.length + 1,
      items: [
        ...templates,
        {
          ...templates[0],
          id: 'test-candidate-systematic-1',
          name: 'test-candidate-systematic-1',
          collection: 'systematic-trading',
        },
      ],
    });
    const person = await openBuilder();
    await showList(person, 'Templates');

    const shelf = await screen.findByTestId('template-shelf-systematic-trading');
    expect(within(shelf).getAllByRole('listitem')).toHaveLength(1);
    expect(shelf).toHaveTextContent('test-candidate-systematic-1');
    expect(shelf).toHaveTextContent(/not validated performance claims/i);
  });

  it('loads a template into the builder as a working, unsaved strategy', async () => {
    const person = await openBuilder();
    await showList(person, 'Templates');
    await screen.findByTestId('template-list');

    await person.click(
      screen.getByRole('button', { name: /load the rsi mean reversion template/i }),
    );

    expect(screen.getByDisplayValue('RSI mean reversion')).toBeInTheDocument();
    expect(screen.getByTestId('strategy-summary')).toHaveTextContent(/Enter when RSI/);
    // The template's own execution criteria came with it.
    expect(screen.getByTestId('strategy-summary')).toHaveTextContent(/8% stop/);
    expect(screen.getByLabelText(/stop loss/i)).toHaveValue(8);
    // Loading a template starts something unsaved: the first Save must create,
    // never replace the template it came from.
    expect(screen.getByRole('button', { name: /save strategy/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /save as copy/i })).not.toBeInTheDocument();
  });

  it('edits and submits every cross-sectional ranking control', async () => {
    const ranking: RankingSpec = {
      feature: 'momentum_12_1',
      entry_quantile: 0.9,
      exit_quantile: 0.8,
      require_uptrend: false,
    };
    vi.mocked(apiClient.listStrategyTemplates).mockResolvedValue({
      total: 1,
      items: [
        {
          ...templates[0],
          id: 'cross-sectional-momentum',
          name: 'Cross-sectional momentum',
          components: [],
          ranking,
          execution: {
            ...DEFAULT_EXECUTION,
            position_sizing: 'equal_active',
            rebalance_frequency: 'monthly',
          },
        },
      ],
    });
    vi.mocked(apiClient.createStrategyRun).mockRejectedValue(
      new apiClient.ApiError(0, 'no backend'),
    );
    const person = await openBuilder();
    await showList(person, 'Templates');
    await screen.findByTestId('template-list');
    await person.click(
      screen.getByRole('button', { name: /load the cross-sectional momentum template/i }),
    );

    const section = screen.getByRole('region', { name: 'Cross-sectional ranking' });
    expect(within(section).getByLabelText('Ranking feature')).toHaveValue('momentum_12_1');
    expect(within(section).getByLabelText('Entry quantile')).toHaveValue(0.9);
    expect(within(section).getByLabelText('Exit quantile')).toHaveValue(0.8);
    expect(screen.queryByTestId('builder-no-components')).not.toBeInTheDocument();
    expect(screen.getByTestId('strategy-summary')).toHaveTextContent(/top 10%.*top 20%/);

    await person.selectOptions(within(section).getByLabelText('Ranking feature'), 'high_52_week');
    await person.clear(within(section).getByLabelText('Entry quantile'));
    await person.type(within(section).getByLabelText('Entry quantile'), '0.85');
    await person.clear(within(section).getByLabelText('Exit quantile'));
    await person.type(within(section).getByLabelText('Exit quantile'), '0.75');
    await person.click(within(section).getByRole('checkbox', { name: 'Require SMA200 uptrend' }));

    expect(screen.getByTestId('strategy-summary')).toHaveTextContent(/52-week high/);
    expect(screen.getByTestId('strategy-summary')).toHaveTextContent(/SMA200/);
    expect(screen.queryByTestId('strategy-blockers')).not.toBeInTheDocument();
    await person.type(screen.getByLabelText(/add tickers/i), 'ZZTRND{Enter}');
    await person.click(screen.getByRole('button', { name: /submit backtest/i }));

    await waitFor(() => expect(apiClient.createStrategyRun).toHaveBeenCalledTimes(1));
    const body = vi.mocked(apiClient.createStrategyRun).mock.calls[0][0];
    expect(body.strategy?.components).toEqual([]);
    expect(body.strategy?.ranking).toEqual({
      feature: 'high_52_week',
      entry_quantile: 0.85,
      exit_quantile: 0.75,
      require_uptrend: true,
    });

    // A ranking can be taken off again, leaving an ordinary empty draft.
    await person.click(within(section).getByRole('button', { name: 'Remove ranking' }));
    expect(screen.queryByRole('region', { name: 'Cross-sectional ranking' })).toBeNull();
    expect(screen.getByTestId('builder-no-components')).toBeInTheDocument();
  });

  it('hides combine controls and describes percentile scores for a ranking', async () => {
    vi.mocked(apiClient.listStrategyTemplates).mockResolvedValue({
      total: 1,
      items: [
        {
          ...templates[0],
          id: 'cross-sectional-momentum',
          name: 'Cross-sectional momentum',
          components: [],
          ranking: {
            feature: 'momentum_12_1',
            entry_quantile: 0.9,
            exit_quantile: 0.8,
            require_uptrend: false,
          },
          execution: {
            ...DEFAULT_EXECUTION,
            position_sizing: 'signal_strength',
            rebalance_frequency: 'monthly',
          },
        },
      ],
    });
    const person = await openBuilder();
    await showList(person, 'Templates');
    await screen.findByTestId('template-list');
    await person.click(
      screen.getByRole('button', { name: /load the cross-sectional momentum template/i }),
    );

    expect(screen.queryByLabelText(/entry logic/i)).not.toBeInTheDocument();
    expect(screen.getByLabelText(/position sizing/i)).toHaveAccessibleDescription(
      /cross-sectional percentile/,
    );
    expect(screen.getByLabelText(/min allocation score/i)).toHaveAccessibleDescription(
      /cross-sectional percentile/,
    );
    await person.selectOptions(
      screen.getByLabelText(/position sizing/i),
      'signal_inverse_volatility',
    );
    expect(screen.getByTestId('strategy-summary')).toHaveTextContent(
      /signal strength \(the cross-sectional percentile\)/,
    );
  });

  it('keeps a template honest against a registry that lacks its rules', async () => {
    vi.mocked(apiClient.listModels).mockResolvedValue({ total: 1, items: [rsiThreshold] });
    const person = await openBuilder();
    await showList(person, 'Templates');
    await screen.findByTestId('template-list');

    // Donchian and volume-spike are not registered in this deployment.
    await person.click(screen.getByRole('button', { name: /load the donchian breakout/i }));

    expect(screen.getByTestId('builder-notice')).toHaveTextContent(/donchian-breakout/);
    expect(screen.getByTestId('builder-notice')).toHaveTextContent(/volume-spike/);
    expect(screen.getByTestId('builder-notice')).toHaveTextContent(/does not register/i);
    // The rest of the template did not load a component pointing at a rule
    // that would be rejected on save.
    expect(screen.queryByTestId('component-donchian-breakout-entry')).not.toBeInTheDocument();
  });

  it('explains templates that could not be loaded, and offers a retry', async () => {
    vi.mocked(apiClient.listStrategyTemplates).mockRejectedValue(
      new apiClient.ApiError(0, 'Backend unreachable'),
    );
    const person = await openBuilder();
    await showList(person, 'Templates');

    const error = await screen.findByTestId('templates-error');
    expect(error).toHaveAttribute('role', 'alert');
    expect(within(error).getByRole('button', { name: /try again/i })).toBeInTheDocument();
  });

  it('saves the spec it is showing, with roles and coerced parameters', async () => {
    vi.mocked(apiClient.createStrategy).mockImplementation(async (spec) => ({
      ...spec,
      id: 'strategy-1',
      owner_id: 'user-1',
      created_at: '2026-09-20T00:00:00Z',
      updated_at: '2026-09-20T00:00:00Z',
    }));
    const person = await openBuilder();

    await person.click(addFrom('rsi-threshold', 'Entry'));
    await person.click(addFrom('adx-trend-filter', 'Filter'));
    const name = screen.getByLabelText('Name');
    await person.clear(name);
    await person.type(name, 'Oversold in an uptrend');
    await person.click(screen.getByRole('button', { name: /save strategy/i }));

    await waitFor(() => expect(apiClient.createStrategy).toHaveBeenCalledTimes(1));
    const spec = vi.mocked(apiClient.createStrategy).mock.calls[0][0] as StrategySpec;
    expect(spec.name).toBe('Oversold in an uptrend');
    expect(spec.components.map((component) => [component.rule_name, component.role])).toEqual([
      ['rsi-threshold', 'entry'],
      ['adx-trend-filter', 'filter'],
    ]);
    // Strings in the form, numbers on the wire — coerced through paramSpec.
    expect(spec.components[0].parameters).toEqual({ period: 14, oversold: 30 });
    expect(spec.entry_logic).toBe('all');
  });

  it('keeps edits made while a save is in flight', async () => {
    let resolveSave: (strategy: apiClient.Strategy) => void;
    vi.mocked(apiClient.createStrategy).mockReturnValue(
      new Promise((resolve) => {
        resolveSave = resolve;
      }),
    );
    const person = await openBuilder();
    await person.click(addFrom('rsi-threshold', 'Entry'));
    await person.clear(screen.getByLabelText('Name'));
    await person.type(screen.getByLabelText('Name'), 'Submitted name');
    await person.click(screen.getByRole('button', { name: /save strategy/i }));
    await person.clear(screen.getByLabelText('Name'));
    await person.type(screen.getByLabelText('Name'), 'Newer edit');
    await person.selectOptions(screen.getByLabelText(/position sizing/i), 'fixed_notional');

    resolveSave!({
      ...vi.mocked(apiClient.createStrategy).mock.calls[0][0],
      id: 'strategy-1',
      owner_id: 'user-1',
      created_at: '2026-09-20T00:00:00Z',
      updated_at: '2026-09-20T00:00:00Z',
    });
    expect(await screen.findByTestId('draft-unsaved')).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveValue('Newer edit');
    expect(screen.getByLabelText(/position sizing/i)).toHaveValue('fixed_notional');
  });

  it('attaches a saved copy to the editor, not its original', async () => {
    let nextId = 1;
    vi.mocked(apiClient.createStrategy).mockImplementation(async (spec) => ({
      ...spec,
      id: `strategy-${nextId++}`,
      owner_id: 'user-1',
      created_at: '2026-09-20T00:00:00Z',
      updated_at: '2026-09-20T00:00:00Z',
    }));
    vi.mocked(apiClient.replaceStrategy).mockImplementation(async (id, spec) => ({
      ...spec,
      id,
      owner_id: 'user-1',
      created_at: '2026-09-20T00:00:00Z',
      updated_at: '2026-09-20T00:00:00Z',
    }));
    const person = await openBuilder();
    await person.click(addFrom('rsi-threshold', 'Entry'));
    await person.click(screen.getByRole('button', { name: /save strategy/i }));
    await screen.findByRole('button', { name: /save as copy/i });
    await person.click(screen.getByRole('button', { name: /save as copy/i }));
    await waitFor(() => expect(apiClient.createStrategy).toHaveBeenCalledTimes(2));

    await person.click(screen.getByRole('button', { name: 'Save', exact: true }));

    await waitFor(() => expect(apiClient.replaceStrategy).toHaveBeenCalledTimes(1));
    expect(vi.mocked(apiClient.replaceStrategy).mock.calls[0][0]).toBe('strategy-2');
  });

  it('does not attach a completed create to a different draft', async () => {
    let resolveSave: (strategy: apiClient.Strategy) => void;
    vi.mocked(apiClient.createStrategy).mockReturnValue(
      new Promise((resolve) => {
        resolveSave = resolve;
      }),
    );
    const person = await openBuilder();
    await person.click(addFrom('rsi-threshold', 'Entry'));
    await person.click(screen.getByRole('button', { name: /save strategy/i }));
    await showList(person, 'Templates');
    await screen.findByTestId('template-list');
    await person.click(
      screen.getByRole('button', { name: /load the rsi mean reversion template/i }),
    );
    await person.click(screen.getByRole('button', { name: /discard and continue/i }));

    resolveSave!({
      ...vi.mocked(apiClient.createStrategy).mock.calls[0][0],
      id: 'strategy-1',
      owner_id: 'user-1',
      created_at: '2026-09-20T00:00:00Z',
      updated_at: '2026-09-20T00:00:00Z',
    });
    expect(await screen.findByRole('button', { name: /save strategy/i })).toBeInTheDocument();
    expect(screen.queryByTestId('draft-saved')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /save as copy/i })).not.toBeInTheDocument();
  });

  it('removes a saved protective-exit warning when the stop is removed', async () => {
    vi.mocked(apiClient.createStrategy).mockImplementation(async (spec) => ({
      ...spec,
      id: 'strategy-1',
      owner_id: 'user-1',
      created_at: '2026-09-20T00:00:00Z',
      updated_at: '2026-09-20T00:00:00Z',
      warnings: ['The saved stop may exit a position.'],
    }));
    const person = await openBuilder();
    await person.click(addFrom('rsi-threshold', 'Entry'));
    await person.type(screen.getByLabelText(/stop loss/i), '10');
    await person.click(screen.getByRole('button', { name: /save strategy/i }));
    expect(await screen.findByTestId('strategy-warnings')).toHaveTextContent(
      /The saved stop may exit/,
    );

    await person.clear(screen.getByLabelText(/stop loss/i));
    expect(screen.queryByTestId('strategy-warnings')).not.toHaveTextContent(/The saved stop/);
  });

  it('will not run a strategy the engine would refuse, and says why beside Submit', async () => {
    const person = await openBuilder();
    await person.type(screen.getByLabelText(/add tickers/i), 'ZZTRND{Enter}');
    const run = screen.getByRole('button', { name: /submit backtest/i });

    // Nothing added yet: disabled with the reason, not enabled into a 422.
    expect(run).toBeDisabled();
    expect(screen.getByTestId('strategy-blockers')).toHaveTextContent(/add at least one rule/i);

    // A filter alone still cannot open a position.
    await person.click(addFrom('adx-trend-filter', 'Filter'));
    expect(run).toBeDisabled();
    expect(screen.getByTestId('strategy-blockers')).toHaveTextContent(/filters only gate entries/i);

    // An entry signal is what makes it runnable.
    await person.click(addFrom('rsi-threshold', 'Entry'));
    expect(screen.queryByTestId('strategy-blockers')).not.toBeInTheDocument();
    expect(run).toBeEnabled();
    expect(apiClient.createStrategyRun).not.toHaveBeenCalled();
  });

  it('submits a portfolio allocation, refusing an out-of-range one beside Submit', async () => {
    vi.mocked(apiClient.createStrategyRun).mockRejectedValue(
      new apiClient.ApiError(0, 'no backend'),
    );
    const person = await openBuilder();
    await person.click(addFrom('rsi-threshold', 'Entry'));
    await person.type(screen.getByLabelText(/add tickers/i), 'ZZTRND{Enter}');

    await person.selectOptions(screen.getByLabelText(/position sizing/i), 'signal_strength');
    expect(screen.getByTestId('execution-summary')).toHaveTextContent(/signal strength allocation/);
    expect(screen.getByTestId('strategy-summary')).toHaveTextContent(
      /in proportion to signal strength/,
    );

    await person.type(screen.getByLabelText(/target exposure/i), '150');
    const run = screen.getByRole('button', { name: /submit backtest/i });
    expect(run).toBeDisabled();
    expect(screen.getByTestId('strategy-blockers')).toHaveTextContent(/target exposure/i);

    await person.clear(screen.getByLabelText(/target exposure/i));
    await person.type(screen.getByLabelText(/target exposure/i), '80');
    expect(run).toBeEnabled();
    await person.click(run);

    await waitFor(() => expect(apiClient.createStrategyRun).toHaveBeenCalledTimes(1));
    const body = vi.mocked(apiClient.createStrategyRun).mock.calls[0][0];
    expect(body.strategy?.execution).toMatchObject({
      position_sizing: 'signal_strength',
      sizing_value: null,
      target_exposure: 0.8,
    });
  });

  it('keeps a template on its own sizing mode, with no allocation fields', async () => {
    vi.mocked(apiClient.createStrategyRun).mockRejectedValue(
      new apiClient.ApiError(0, 'no backend'),
    );
    const person = await openBuilder();
    await showList(person, 'Templates');
    await screen.findByTestId('template-list');
    await person.click(
      screen.getByRole('button', { name: /load the rsi mean reversion template/i }),
    );
    await person.type(screen.getByLabelText(/add tickers/i), 'ZZTRND{Enter}');
    await person.click(screen.getByRole('button', { name: /submit backtest/i }));

    await waitFor(() => expect(apiClient.createStrategyRun).toHaveBeenCalledTimes(1));
    const execution = vi.mocked(apiClient.createStrategyRun).mock.calls[0][0].strategy?.execution;
    expect(execution?.position_sizing).toBe('equal_weight');
    expect(Object.keys(execution ?? {})).not.toContain('target_exposure');
    expect(Object.keys(execution ?? {})).not.toContain('rebalance_frequency');
  });

  it('runs on the bars chosen in Universe & window', async () => {
    vi.mocked(apiClient.createStrategyRun).mockRejectedValue(
      new apiClient.ApiError(0, 'no backend'),
    );
    const person = await openBuilder();
    await person.click(addFrom('rsi-threshold', 'Entry'));
    await person.type(screen.getByLabelText(/add tickers/i), 'ZZTRND{Enter}');
    fireEvent.change(screen.getByLabelText('Start'), { target: { value: '2024-01-01' } });
    fireEvent.change(screen.getByLabelText('End'), { target: { value: '2024-03-31' } });

    await person.selectOptions(screen.getByLabelText('Bars'), '5m');
    // 65 sessions x 78 bars, said before anything is sent.
    expect(screen.getByTestId('strategy-run-size')).toHaveTextContent('5,070 bars');
    await person.click(screen.getByRole('button', { name: /submit backtest/i }));

    await waitFor(() => expect(apiClient.createStrategyRun).toHaveBeenCalledTimes(1));
    const body = vi.mocked(apiClient.createStrategyRun).mock.calls[0][0];
    expect(body.strategy?.execution).toMatchObject({
      bar_frequency: '5m',
      intraday_resolution: 'daily',
    });
  });

  it('will not send an intraday run from before the minute data starts', async () => {
    const person = await openBuilder();
    await person.click(addFrom('rsi-threshold', 'Entry'));
    await person.type(screen.getByLabelText(/add tickers/i), 'ZZTRND{Enter}');
    fireEvent.change(screen.getByLabelText('Start'), { target: { value: '2015-01-02' } });
    fireEvent.change(screen.getByLabelText('End'), { target: { value: '2015-12-31' } });

    await person.selectOptions(screen.getByLabelText('Bars'), '15m');

    expect(screen.getByTestId('strategy-size-blocker')).toHaveTextContent('2016-12-12');
    expect(screen.getByRole('button', { name: /submit backtest/i })).toBeDisabled();
  });

  it('runs the strategy that is on screen, not the last one that was saved', async () => {
    vi.mocked(apiClient.createStrategyRun).mockRejectedValue(
      new apiClient.ApiError(0, 'no backend'),
    );
    const person = await openBuilder();

    await person.click(addFrom('rsi-threshold', 'Entry'));
    expect(screen.getByRole('button', { name: /submit backtest/i })).toBeDisabled();

    await person.type(screen.getByLabelText(/add tickers/i), 'ZZTRND{Enter}');
    await person.click(screen.getByRole('button', { name: /submit backtest/i }));

    await waitFor(() => expect(apiClient.createStrategyRun).toHaveBeenCalledTimes(1));
    const body = vi.mocked(apiClient.createStrategyRun).mock.calls[0][0];
    expect(body.symbols).toEqual(['ZZTRND']);
    expect(body.strategy_id).toBeUndefined();
    expect(body.strategy?.components).toHaveLength(1);
    // A failure to reach the backend is an explained state, never a blank one.
    expect(await screen.findByTestId('builder-run-error')).toHaveAttribute('role', 'alert');
  });

  it('adds a handed-over signal as the first entry, with its ticker as the universe', async () => {
    render(
      <RunsProvider>
        <StrategyBuilder
          instruments={instruments}
          seed={{ key: 'k', model: 'rsi-threshold', values: { period: '21' }, symbols: ['ZZMEAN'] }}
        />
      </RunsProvider>,
    );
    await screen.findByTestId('signal-catalogue');

    expect(await screen.findByText(/rsi-threshold added as entry/i)).toBeInTheDocument();
    expect(screen.getByTestId('universe-count')).toHaveTextContent(/1 ticker/i);
    expect(
      within(screen.getByRole('list', { name: /selected tickers/i })).getByText('ZZMEAN'),
    ).toBeInTheDocument();
  });

  it('distinguishes an empty library from one it could not read', async () => {
    const person = await openBuilder();
    // With nothing saved, the library opens on the signals to build from.
    expect(screen.getByRole('tab', { name: /^Signals/ })).toHaveAttribute('aria-selected', 'true');
    await showList(person, 'Mine');
    expect(screen.getByTestId('library-empty')).toHaveTextContent(/nothing saved yet/i);
  });

  it('explains a library that could not be loaded, and offers a retry', async () => {
    vi.mocked(apiClient.listStrategies).mockRejectedValue(
      new apiClient.ApiError(0, 'Backend unreachable'),
    );
    const person = await openBuilder();
    await showList(person, 'Mine');

    const error = await screen.findByTestId('library-error');
    expect(error).toHaveAttribute('role', 'alert');
    expect(within(error).getByRole('button', { name: /try again/i })).toBeInTheDocument();
  });
});
