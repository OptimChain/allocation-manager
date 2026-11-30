import React from 'react';
import { render, screen } from '@testing-library/react';
import EventPriceChart, { EventTag, eventPoints } from './EventPriceChart';
import type { CoverageName, StopRiskEvent } from '../services/stopEventStream';

jest.mock('../services/twelveDataService', () => ({
  getIntradaySeries: () => Promise.resolve([]),
}));

jest.mock('recharts', () => {
  const Original = jest.requireActual('recharts');
  return {
    ...Original,
    ResponsiveContainer: ({ children }: { children: React.ReactNode }) => (
      <div data-testid="responsive-container">{children}</div>
    ),
    ComposedChart: ({ children }: { children: React.ReactNode }) => <svg>{children}</svg>,
    Line: () => null,
    Scatter: () => null,
    ReferenceLine: ({
      x,
      y,
      label,
    }: {
      x?: number;
      y?: number;
      label?: string | { value?: string };
    }) => (
      <g data-testid={x != null ? 'chart-expiry-line' : 'chart-target-line'} data-x={x} data-y={y}>
        {typeof label === 'string' ? label : label?.value}
      </g>
    ),
    XAxis: () => null,
    YAxis: () => null,
    CartesianGrid: () => null,
    Tooltip: () => null,
  };
});

const NAME: CoverageName = {
  symbol: 'NBIS',
  quantity: 89.126,
  covered_qty: 22,
  uncovered_qty: 67.126,
  coverage_pct: 0.25,
  trail_percent: 6,
  coded_trail_percent: 6,
  stop_price: 159.7,
  last_trail_price: 160.22,
  mark: 165.46,
  avg_entry: 177.98,
  equity: 14750,
  profit_loss: -1116,
  profit_loss_pct: -7,
  stop_id: 'stop-nbis',
  stop_type: 'market',
  stop_state: 'confirmed',
};

const EVENTS: StopRiskEvent[] = [
  {
    type: 'engine',
    id: 'fill-1',
    code: 'order_filled',
    symbol: 'NBIS',
    side: 'BUY',
    status: 'filled',
    order_type: 'limit',
    price: 165.4,
    ts: new Date().toISOString(),
    message: 'BUY 1 NBIS',
  },
];

describe('EventPriceChart target overlay', () => {
  beforeEach(() => jest.useFakeTimers({ now: new Date('2026-10-19T20:00:00Z'), doNotFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask'] }));
  afterEach(() => jest.useRealTimers());

  it('draws NBIS sit, held 220/230C strikes, and BEs with DTE on the chart', async () => {
    const now = Date.now();
    render(
      <EventPriceChart
        events={EVENTS}
        ticks={{ NBIS: [{ symbol: 'NBIS', price: 165.46, ts: new Date(now).toISOString() }] }}
        names={[NAME]}
        symbol="NBIS"
        loadBackfill={async () => [
          { timestamp: now - 60 * 60 * 1000, price: 164 },
          { timestamp: now - 30 * 60 * 1000, price: 168 },
          { timestamp: now, price: 165.46 },
        ]}
      />,
    );

    expect(await screen.findByTestId('event-price-chart')).toBeTruthy();
    const chips = screen.getAllByTestId('chart-target');
    expect(chips.map((el) => el.getAttribute('data-kind')).sort()).toEqual(
      ['breakeven', 'breakeven', 'held', 'held', 'sit', 'stop'].sort(),
    );
    expect(chips.some((el) => /sit/i.test(el.textContent || ''))).toBe(true);
    expect(chips.some((el) => /230C/.test(el.textContent || ''))).toBe(true);
    expect(chips.some((el) => /\d+d/.test(el.textContent || ''))).toBe(true);

    const lines = screen.getAllByTestId('chart-target-line');
    const ys = lines.map((el) => Number(el.getAttribute('data-y')));
    expect(ys).toContain(159.7);
    expect(ys).toContain(220);
    expect(ys).toContain(230);
    expect(ys.some((y) => Math.abs(y - 236.45) < 0.02)).toBe(true);

    expect(screen.getByRole('button', { name: 'To exp' }).getAttribute('aria-pressed')).toBe('true');
    const expiryLines = screen.getAllByTestId('chart-expiry-line');
    expect(expiryLines.some((el) => /Nov 20/.test(el.textContent || ''))).toBe(true);
    expect(expiryLines.some((el) => /Nov 27/.test(el.textContent || ''))).toBe(true);
  });

  it('does not plot an after-hours engine ask as last sale', async () => {
    const now = Date.now();
    render(
      <EventPriceChart
        events={EVENTS}
        ticks={{ NBIS: [{ symbol: 'NBIS', price: 195.75, ts: new Date(now).toISOString() }] }}
        names={[{ ...NAME, mark: 195.75 }]}
        symbol="NBIS"
        loadBackfill={async () => [
          { timestamp: now - 60 * 60 * 1000, price: 164 },
          { timestamp: now, price: 170.24 },
        ]}
      />,
    );

    expect(await screen.findByTestId('event-price-chart')).toBeTruthy();
    const note = await screen.findByTestId('engine-ask-note');
    expect(note.textContent).toMatch(/195\.75/);
    expect(note.textContent).toMatch(/ask/i);
    expect(screen.queryByTestId('engine-quote-legend')).toBeNull();
  });

  it('switches the price line to the earnings color inside an earnings window', async () => {
    const now = Date.now();
    const props = {
      events: EVENTS,
      ticks: {},
      names: [NAME],
      symbol: 'NBIS',
      loadBackfill: async () => [{ timestamp: now, price: 165.46 }],
    };
    const { unmount } = render(<EventPriceChart {...props} />);
    expect(await screen.findByTestId('event-price-chart')).toBeTruthy();
    expect(screen.queryByTestId('earnings-legend')).toBeNull();
    unmount();

    render(
      <EventPriceChart
        {...props}
        earnings={[
          { symbol: 'NBIS', start_time: new Date(now - 3600e3).toISOString(), end_time: new Date(now + 3600e3).toISOString() },
        ]}
      />,
    );
    const legend = await screen.findByTestId('earnings-legend');
    expect(legend.querySelector('line')?.getAttribute('stroke')).toBe('#a855f7');
  });
});

describe('option events on the chart', () => {
  const OPTION: StopRiskEvent = {
    type: 'engine',
    asset: 'option',
    id: 'opt-1',
    symbol: 'NBIS',
    side: 'BUY',
    status: 'filled',
    order_type: 'option',
    quantity: 10,
    price: 230,
    premium: 1.5,
    strike: 230,
    option_type: 'call',
    ts: new Date().toISOString(),
    message: 'BUY 10 NBIS 230C 12/04 open @ 1.50',
  };

  it('places option orders at their strike alongside equity tags', () => {
    const points = eventPoints([...EVENTS, OPTION], 'NBIS');
    expect(points.map((p) => p.price).sort()).toEqual([165.4, 230]);
  });

  it('draws options as circles (filled once filled, hollow while open) and equity as polygons', () => {
    const { container, rerender } = render(
      <svg>
        <EventTag cx={10} cy={10} payload={{ t: 1, price: 230, event: OPTION }} />
      </svg>,
    );
    const circle = container.querySelector('circle[data-asset="option"]');
    expect(circle).not.toBeNull();
    expect(circle?.getAttribute('fill')).toBe('#10b981');

    rerender(
      <svg>
        <EventTag cx={10} cy={10} payload={{ t: 1, price: 230, event: { ...OPTION, side: 'SELL', status: 'queued' } }} />
      </svg>,
    );
    const open = container.querySelector('circle[data-asset="option"]');
    expect(open?.getAttribute('stroke')).toBe('#ef4444');
    expect(open?.getAttribute('fill')).toContain('--chart-surface');

    rerender(
      <svg>
        <EventTag cx={10} cy={10} payload={{ t: 1, price: 165.4, event: EVENTS[0] }} />
      </svg>,
    );
    expect(container.querySelector('circle')).toBeNull();
    expect(container.querySelector('polygon[data-testid="event-tag"]')).not.toBeNull();
  });
});
