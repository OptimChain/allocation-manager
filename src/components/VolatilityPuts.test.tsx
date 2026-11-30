import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import VolatilityPuts from './VolatilityPuts';
import { tradingViewSymbol } from './TradingViewChart';
import { ThemeProvider } from '../contexts/ThemeContext';
import { inDateRange, type StopRiskSnapshot } from '../services/stopEventStream';

jest.mock('recharts', () => {
  const Original = jest.requireActual('recharts');
  return {
    ...Original,
    ResponsiveContainer: ({ children }: { children: React.ReactNode }) => (
      <div data-testid="responsive-container">{children}</div>
    ),
    ComposedChart: ({ children }: { children: React.ReactNode }) => <svg>{children}</svg>,
    Line: () => null,
    Scatter: ({ data }: { data: unknown[] }) => <g data-testid="scatter" data-count={data.length} />,
    ReferenceLine: () => null,
    XAxis: () => null,
    YAxis: () => null,
    CartesianGrid: () => null,
    Tooltip: () => null,
  };
});

jest.mock('../services/twelveDataService', () => ({
  getIntradaySeries: () => Promise.resolve([]),
}));

jest.mock('../hooks/useStopEventStream', () => ({
  useStopEventStream: () => ({
    snapshot: { as_of: '', names: [], events: [] },
    ticks: {},
    connected: false,
    error: null,
  }),
}));

const SNAPSHOT: StopRiskSnapshot = {
  as_of: '2026-10-14T00:00:00Z',
  names: [
    {
      symbol: 'NBIS',
      quantity: 120.126,
      covered_qty: 35,
      uncovered_qty: 85.126,
      coverage_pct: 0.29,
      trail_percent: 6,
      coded_trail_percent: 6,
      stop_price: 194.96,
      last_trail_price: 195.36,
      mark: 208.8,
      avg_entry: 212.14,
      equity: 25082,
      profit_loss: -402,
      profit_loss_pct: -1.58,
      stop_id: 'stop-nbis',
      stop_type: 'market',
      stop_state: 'confirmed',
    },
    {
      symbol: 'MU',
      quantity: 1,
      covered_qty: 1,
      uncovered_qty: 0,
      coverage_pct: 1,
      trail_percent: 4,
      coded_trail_percent: 4,
      stop_price: 92.16,
      last_trail_price: 92.2,
      mark: 96,
      avg_entry: 100,
      equity: 96,
      profit_loss: -4,
      profit_loss_pct: -4,
      stop_id: 'stop-mu',
      stop_type: 'limit',
      stop_state: 'confirmed',
    },
  ],
  events: [
    {
      type: 'engine',
      id: 'o-1',
      code: 'order_filled',
      symbol: 'NBIS',
      side: 'BUY',
      status: 'filled',
      order_type: 'limit',
      price: 178.5,
      ts: '2026-10-14T22:39:30Z',
      message: 'BUY 1 NBIS limit @ 178.50',
    },
    {
      type: 'engine',
      id: 'o-2',
      code: 'order_queued',
      symbol: 'NBIS',
      side: 'SELL',
      status: 'queued',
      order_type: 'stop',
      price: 174.92,
      ts: '2026-10-14T22:30:02Z',
      message: 'SELL 20 NBIS stop @ 174.92',
    },
  ],
};

describe('VolatilityPuts', () => {
  // The chart's 1D window is relative to now; pin it just after the fixture events.
  beforeEach(() =>
    jest.useFakeTimers({
      now: new Date('2026-10-14T23:00:00Z'),
      doNotFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask'],
    }),
  );
  afterEach(() => jest.useRealTimers());

  it('renders MU/NBIS coverage, the engine event feed, and event tags on the price chart', () => {
    const ticks = { NBIS: [{ symbol: 'NBIS', price: 179, ts: '2026-10-14T22:40:00Z' }] };
    render(<VolatilityPuts snapshot={SNAPSHOT} ticks={ticks} connected symbol="NBIS" />);
    expect(screen.getByTestId('coverage-NBIS').textContent).toMatch(/partial cover/);
    expect(screen.getByTestId('coverage-NBIS').id).toBe('coverage-NBIS');
    expect(screen.getByTestId('coverage-MU').textContent).toMatch(/covered/);
    expect(screen.getByTestId('sse-status').textContent).toMatch(/live/);
    expect(screen.getAllByTestId('live-event')[0].textContent).toMatch(/order_filled/);
    expect(screen.getByTestId('scatter').getAttribute('data-count')).toBe('2');
    expect(screen.getByRole('tab', { name: 'NBIS' }).getAttribute('aria-selected')).toBe('true');
  });

  it('date filter narrows both the event feed and the chart tags', () => {
    render(<VolatilityPuts snapshot={SNAPSHOT} ticks={{}} connected symbol="NBIS" />);
    expect(screen.getAllByTestId('live-event')).toHaveLength(2);

    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-10-16' } });
    expect(screen.queryAllByTestId('live-event')).toHaveLength(0);
    expect(screen.getByText('No events in this date range')).toBeTruthy();
    expect(screen.getByTestId('scatter').getAttribute('data-count')).toBe('0');

    fireEvent.click(screen.getByText('Clear'));
    expect(screen.getAllByTestId('live-event')).toHaveLength(2);
  });

  it('lists call debit spreads as other tickets even when focused on NBIS', () => {
    render(<VolatilityPuts snapshot={SNAPSHOT} ticks={{}} connected symbol="NBIS" />);
    const sheet = screen.getByTestId('spread-tickets');
    expect(sheet.textContent).toMatch(/1050\/1100C/);
    expect(sheet.textContent).toMatch(/380\/400C/);
    expect(sheet.textContent).toMatch(/38\/40C/);
    expect(sheet.querySelectorAll('li')).toHaveLength(3);
    expect(sheet.textContent).toMatch(/NET 400C vol 36/);
  });

  it('reports a clicked symbol chip to the owner and follows the symbol it is given', () => {
    const onSymbolChange = jest.fn();
    const { rerender } = render(
      <VolatilityPuts snapshot={SNAPSHOT} ticks={{}} connected symbol="nbis" onSymbolChange={onSymbolChange} />,
    );
    expect(screen.getByRole('tab', { name: 'NBIS' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByRole('tab', { name: 'MU' }));
    expect(onSymbolChange).toHaveBeenCalledWith('MU');
    expect(screen.getByRole('tab', { name: 'NBIS' }).getAttribute('aria-selected')).toBe('true');

    rerender(<VolatilityPuts snapshot={SNAPSHOT} ticks={{}} connected symbol="MU" onSymbolChange={onSymbolChange} />);
    expect(screen.getByRole('tab', { name: 'MU' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.queryAllByTestId('live-event')).toHaveLength(0);
  });

  it('embeds a TradingView frame for the selected symbol and moves it when a chip is clicked', () => {
    const embedded = () => {
      const src = screen.getByTitle(/TradingView chart/).getAttribute('src') as string;
      const [base, hash] = src.split('#');
      expect(base).toMatch(/^https:\/\/www\.tradingview-widget\.com\/embed-widget\/advanced-chart\//);
      return JSON.parse(decodeURIComponent(hash));
    };
    render(<VolatilityPuts snapshot={SNAPSHOT} ticks={{}} connected symbol="MU" />);
    expect(embedded()).toMatchObject({ symbol: 'MU', theme: 'light' });
    fireEvent.click(screen.getByRole('tab', { name: 'NBIS' }));
    expect(embedded().symbol).toBe('NBIS');
    expect(screen.queryAllByTitle(/TradingView chart/)).toHaveLength(1);
  });

  it('themes the TradingView frame dark when the app is dark', () => {
    localStorage.setItem('theme', 'dark');
    render(
      <ThemeProvider>
        <VolatilityPuts snapshot={SNAPSHOT} ticks={{}} connected symbol="NBIS" onSymbolChange={() => {}} />
      </ThemeProvider>,
    );
    const hash = (screen.getByTitle(/TradingView chart/).getAttribute('src') as string).split('#')[1];
    expect(JSON.parse(decodeURIComponent(hash)).theme).toBe('dark');
    localStorage.removeItem('theme');
  });

  it('shows the spread card before expiry and hides it once every spread has expired', () => {
    const { unmount } = render(<VolatilityPuts snapshot={SNAPSHOT} ticks={{}} connected symbol="NBIS" />);
    expect(screen.getByTestId('spread-tickets')).toBeTruthy();
    unmount();

    jest.setSystemTime(new Date('2026-11-30T20:00:00Z'));
    render(<VolatilityPuts snapshot={SNAPSHOT} ticks={{}} connected symbol="NBIS" />);
    expect(screen.queryByTestId('spread-tickets')).toBeNull();
  });

  it('prints coverage quantities with at most three decimals', () => {
    render(<VolatilityPuts snapshot={SNAPSHOT} ticks={{}} connected symbol="NBIS" />);
    expect(screen.getByTestId('coverage-NBIS').textContent).toMatch(/35 \/ 120\.126/);
  });

  it('maps desk symbols to TradingView symbols', () => {
    expect(tradingViewSymbol('BTC')).toBe('BITSTAMP:BTCUSD');
    expect(tradingViewSymbol('NBIS')).toBe('NBIS');
  });

  it('inDateRange keeps events inside inclusive local-day bounds', () => {
    const at = (iso: string) => ({ type: 'engine', ts: iso });
    const local = (d: string, h: number) => new Date(`${d}T${String(h).padStart(2, '0')}:00:00`).toISOString();
    const events = [at(local('2026-10-13', 23)), at(local('2026-10-14', 0)), at(local('2026-10-14', 23)), at(local('2026-10-15', 0)), { type: 'engine' }];
    expect(inDateRange(events, '2026-10-14', '2026-10-14')).toEqual([events[1], events[2]]);
    expect(inDateRange(events, '2026-10-15', '')).toEqual([events[3]]);
    expect(inDateRange(events, '', '')).toBe(events);
  });
});
