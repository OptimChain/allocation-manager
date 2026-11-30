import { useEffect, useMemo, useRef, useState } from 'react';
import { Activity, FileText, Download, Radio } from 'lucide-react';
import { useStopEventStream, type PriceTicks } from '../hooks/useStopEventStream';
import {
  DESIGNATED_SYMBOLS,
  eventTs,
  inDateRange,
  type CoverageName,
  type StopRiskEvent,
  type StopRiskSnapshot,
} from '../services/stopEventStream';
import EventPriceChart, { chartSymbols } from './EventPriceChart';
import TradingViewChart from './TradingViewChart';
import { BOUNCE_TICKETS, OVERLAY_SYMBOLS, SPREAD_TICKETS, isExpired } from './chartTargets';

const WHITEPAPER_URL =
  'https://raw.githubusercontent.com/IamJasonBian/allocation-gym/IamJasonBian/audit-redis-proto/docs/7/iwn_vol_analysis.pdf';

function money(n: number | null | undefined): string {
  if (n == null || Number.isNaN(n)) return '—';
  return n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 });
}

function fmtTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const normalized = !iso.endsWith('Z') && !/[+-]\d{2}:\d{2}$/.test(iso) ? `${iso}Z` : iso;
  return new Date(normalized).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'America/New_York',
  });
}

function qty(n: number): string {
  return String(Number(n.toFixed(3)));
}

function NameCard({
  name,
  focused,
  onSelect,
}: {
  name: CoverageName;
  focused: boolean;
  onSelect: () => void;
}) {
  const cardRef = useRef<HTMLButtonElement>(null);
  const whole = Math.floor(name.quantity);
  const uncovered = name.uncovered_qty >= 1;
  const badge = whole < 1
    ? (name.quantity > 0 ? 'fractional' : 'no lot')
    : uncovered
      ? 'partial cover'
      : 'covered';

  useEffect(() => {
    if (focused) cardRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  }, [focused]);

  return (
    <button
      type="button"
      ref={cardRef}
      id={`coverage-${name.symbol}`}
      data-testid={`coverage-${name.symbol}`}
      aria-pressed={focused}
      onClick={onSelect}
      className={`rounded-lg border p-5 w-full text-left ${
        focused
          ? 'border-gray-900 dark:border-white'
          : 'border-gray-200 dark:border-zinc-800'
      } bg-white dark:bg-zinc-950`}
    >
      <div className="flex items-baseline justify-between">
        <div>
          <p className="text-xs uppercase tracking-wide text-gray-400 dark:text-zinc-500">
            {name.coded_trail_percent}% coded trail
          </p>
          <p className="text-2xl font-semibold text-gray-900 dark:text-white mt-1">{name.symbol}</p>
        </div>
        <span
          className={`text-xs font-medium px-2 py-0.5 rounded ${
            uncovered || badge === 'fractional'
              ? 'bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300'
              : 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300'
          }`}
        >
          {badge}
        </span>
      </div>
      <div className="mt-4 grid grid-cols-2 gap-3 text-sm">
        <div>
          <p className="text-gray-400 dark:text-zinc-500">Mark</p>
          <p className="font-medium text-gray-900 dark:text-white">{money(name.mark)}</p>
        </div>
        <div>
          <p className="text-gray-400 dark:text-zinc-500">Stop</p>
          <p className="font-medium text-gray-900 dark:text-white">{money(name.stop_price)}</p>
        </div>
        <div>
          <p className="text-gray-400 dark:text-zinc-500">Covered</p>
          <p className="font-medium text-gray-900 dark:text-white">
            {qty(name.covered_qty)} / {qty(name.quantity)}
          </p>
        </div>
        <div>
          <p className="text-gray-400 dark:text-zinc-500">Uncovered</p>
          <p className={`font-medium ${uncovered ? 'text-red-600 dark:text-red-400' : 'text-gray-900 dark:text-white'}`}>
            {qty(name.uncovered_qty)}
          </p>
        </div>
      </div>
    </button>
  );
}

function EventRow({ event }: { event: StopRiskEvent }) {
  const tone = 'text-gray-700 dark:text-gray-200';
  return (
    <div className="px-5 py-3 flex items-start gap-3" data-testid="live-event">
      <Activity className="w-4 h-4 mt-0.5 text-gray-400 dark:text-zinc-500" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 flex-wrap">
          {event.symbol && (
            <span className="text-xs font-semibold text-gray-900 dark:text-white">{event.symbol}</span>
          )}
          <span className={`text-xs uppercase tracking-wide ${tone}`}>
            {event.code || event.event_type || event.type}
          </span>
          {event.side && (
            <span
              className={`text-xs font-medium ${
                event.side === 'SELL' ? 'text-red-600 dark:text-red-400' : 'text-emerald-600 dark:text-emerald-400'
              }`}
            >
              {event.side}
            </span>
          )}
          {event.status && (
            <span className="text-xs text-gray-400 dark:text-zinc-500">{event.status}</span>
          )}
          <span className="text-xs text-gray-400 dark:text-zinc-600 ml-auto">{fmtTime(event.ts || event.created_at)}</span>
        </div>
        {event.message && (
          <p className="text-sm text-gray-600 dark:text-gray-300 mt-1">{event.message}</p>
        )}
      </div>
    </div>
  );
}

export default function VolatilityPuts({
  snapshot: snapshotProp,
  ticks: ticksProp,
  connected: connectedProp,
  symbol: symbolProp,
  onSymbolChange,
}: {
  snapshot?: StopRiskSnapshot;
  ticks?: PriceTicks;
  connected?: boolean;
  symbol?: string;
  onSymbolChange?: (symbol: string) => void;
}) {
  const live = useStopEventStream();
  const snapshot = snapshotProp ?? live.snapshot;
  const ticks = ticksProp ?? live.ticks;
  const connected = connectedProp ?? live.connected;
  const [localSymbol, setLocalSymbol] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const datedEvents = inDateRange(snapshot.events, from, to);

  const names = snapshot.names;
  const symbols = useMemo(
    () => chartSymbols(snapshot.events, [...DESIGNATED_SYMBOLS, ...OVERLAY_SYMBOLS]),
    [snapshot.events],
  );
  const symbol = (onSymbolChange ? symbolProp : localSymbol || symbolProp)?.toUpperCase() || symbols[0] || '';
  const select = (s: string) => (onSymbolChange ? onSymbolChange(s) : setLocalSymbol(s));

  const liveSpreads = SPREAD_TICKETS.filter((sp) => !isExpired(sp.expiry));

  const sortedEvents = [...datedEvents]
    .filter((e) => !symbol || !e.symbol || e.symbol.toUpperCase() === symbol)
    .sort((a, b) => eventTs(b) - eventTs(a));

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Live stop desk</h2>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-0.5">
            SSE from the designated trailing-stop book
          </p>
        </div>
        <span
          data-testid="sse-status"
          className={`inline-flex items-center gap-1.5 text-xs ${
            connected ? 'text-emerald-600 dark:text-emerald-400' : 'text-gray-400 dark:text-zinc-500'
          }`}
        >
          <Radio className="w-3.5 h-3.5" />
          {connected ? 'live' : 'connecting'}
        </span>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {names.map((name) => (
          <NameCard
            key={name.symbol}
            name={name}
            focused={symbol === name.symbol}
            onSelect={() => select(name.symbol)}
          />
        ))}
      </div>

      <div className="bg-white dark:bg-zinc-950 rounded-lg border border-gray-200 dark:border-zinc-800 p-5">
        <div className="flex items-center justify-between gap-4 flex-wrap mb-3">
          <h3 className="text-base font-semibold text-gray-900 dark:text-white">{symbol || '—'} price</h3>
          <div className="flex gap-1 flex-wrap" role="tablist">
            {symbols.map((s) => (
              <button
                key={s}
                role="tab"
                aria-selected={s === symbol}
                onClick={() => select(s)}
                className={`text-xs px-2 py-1 rounded border ${
                  s === symbol
                    ? 'border-gray-900 dark:border-white text-gray-900 dark:text-white'
                    : 'border-gray-200 dark:border-zinc-800 text-gray-500 dark:text-zinc-400 hover:border-gray-400'
                }`}
              >
                {s}
              </button>
            ))}
          </div>
        </div>
        {symbol && <TradingViewChart symbol={symbol} />}
      </div>

      <div className="flex items-end gap-3 flex-wrap" role="group" aria-label="Date filter">
        <label className="text-xs text-gray-500 dark:text-gray-400">
          From
          <input
            type="date"
            value={from}
            max={to || undefined}
            onChange={(e) => setFrom(e.target.value)}
            className="block mt-1 px-2 py-1 text-sm rounded border border-gray-200 dark:border-zinc-800 bg-white dark:bg-zinc-950 text-gray-900 dark:text-white"
          />
        </label>
        <label className="text-xs text-gray-500 dark:text-gray-400">
          To
          <input
            type="date"
            value={to}
            min={from || undefined}
            onChange={(e) => setTo(e.target.value)}
            className="block mt-1 px-2 py-1 text-sm rounded border border-gray-200 dark:border-zinc-800 bg-white dark:bg-zinc-950 text-gray-900 dark:text-white"
          />
        </label>
        {(from || to) && (
          <button
            onClick={() => {
              setFrom('');
              setTo('');
            }}
            className="text-xs px-2 py-1.5 rounded border border-gray-200 dark:border-zinc-800 text-gray-500 dark:text-zinc-400 hover:border-gray-400"
          >
            Clear
          </button>
        )}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="lg:col-span-2 min-w-0">
          <EventPriceChart
            events={datedEvents}
            ticks={ticks}
            names={snapshot.names}
            symbol={symbol}
            earnings={snapshot.earnings}
          />
        </div>

        <div className="bg-white dark:bg-zinc-950 rounded-lg border border-gray-200 dark:border-zinc-800 flex flex-col min-w-0">
          <div className="px-5 py-4 border-b border-gray-100 dark:border-zinc-900">
            <h3 className="text-base font-semibold text-gray-900 dark:text-white">Event feed</h3>
            <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5" data-testid="feed-count">
              {from || to
                ? `${sortedEvents.length} engine order events in range`
                : 'Last 160 engine order events'}
            </p>
          </div>
          <div className="divide-y divide-gray-100 dark:divide-zinc-900 max-h-[440px] overflow-y-auto">
            {sortedEvents.length === 0 ? (
              <p className="px-5 py-8 text-sm text-gray-400 dark:text-zinc-600 text-center">
                {from || to ? 'No events in this date range' : 'Waiting for the first SSE snapshot'}
              </p>
            ) : (
              sortedEvents.map((event, i) => (
                <EventRow key={event.id || `${event.code}-${event.symbol}-${i}`} event={event} />
              ))
            )}
          </div>
        </div>
      </div>

      {liveSpreads.length > 0 && (
        <div
          data-testid="spread-tickets"
          className="bg-white dark:bg-zinc-950 rounded-lg border border-gray-200 dark:border-zinc-800 p-5"
        >
          <h3 className="text-base font-semibold text-gray-900 dark:text-white">Other tickets — call debit spreads</h3>
          <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
            1 lot, GFD after 9:35, recipes not OCC. Long the ~0.22Δ call, short the cheap twin
            (vol ≥ 50 both legs). NET 400C vol 36 — no spread. NBIS sits.
          </p>
          <ul className="mt-3 divide-y divide-gray-100 dark:divide-zinc-900">
            {liveSpreads.map((sp) => {
              const naked = BOUNCE_TICKETS.find((t) => t.symbol === sp.symbol && t.action === 'place');
              const width = sp.shortStrike - sp.longStrike;
              const be = sp.longStrike + sp.debit;
              const pair = `${sp.longStrike}/${sp.shortStrike}C`;
              return (
                <li key={`${sp.symbol}-${pair}`} className="py-2.5 flex items-baseline justify-between gap-4 text-sm">
                  <div>
                    <span className="font-medium text-gray-900 dark:text-white">{sp.symbol}</span>
                    <span className="text-gray-500 dark:text-zinc-400"> {pair}</span>
                    <span className="block text-xs text-gray-400 dark:text-zinc-500 mt-0.5">
                      width ${width} · BE {be.toFixed(2)}
                      {naked?.limit != null ? ` · vs naked ${naked.limit.toFixed(2)}` : ' · new name'}
                    </span>
                  </div>
                  <span className="font-medium tabular-nums text-gray-900 dark:text-white">
                    debit {sp.debit.toFixed(2)}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      <div className="flex items-center justify-between gap-4 flex-wrap rounded-lg border border-gray-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 px-4 py-3">
        <div className="flex items-center gap-3 min-w-0">
          <FileText className="w-4 h-4 text-gray-500 dark:text-gray-400 shrink-0" />
          <span className="text-sm font-medium text-gray-900 dark:text-white">
            Grayscale BTC Mini-Trust &amp; IWM Put Hedging
          </span>
          <span className="text-xs text-gray-500 dark:text-gray-400">Technical Report &middot; March 4, 2026</span>
        </div>
        <a
          href={WHITEPAPER_URL}
          download="iwn_vol_analysis.pdf"
          className="inline-flex items-center gap-1.5 text-sm text-gray-700 dark:text-gray-300 hover:underline"
        >
          <Download className="w-4 h-4" />
          Download Whitepaper
        </a>
      </div>
    </div>
  );
}
