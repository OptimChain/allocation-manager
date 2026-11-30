import { useTheme } from '../contexts/ThemeContext';

const EMBED_URL = 'https://www.tradingview-widget.com/embed-widget/advanced-chart/?locale=en';

export function tradingViewSymbol(symbol: string): string {
  return symbol === 'BTC' ? 'BITSTAMP:BTCUSD' : symbol;
}

function tradingViewSrc(symbol: string, isDark: boolean): string {
  const config = {
    symbol: tradingViewSymbol(symbol),
    interval: 'D',
    theme: isDark ? 'dark' : 'light',
    timezone: 'America/New_York',
    style: '1',
    hide_side_toolbar: true,
    allow_symbol_change: false,
    save_image: false,
    autosize: true,
    width: '100%',
    height: '100%',
  };
  return `${EMBED_URL}#${encodeURIComponent(JSON.stringify(config))}`;
}

export default function TradingViewChart({ symbol }: { symbol: string }) {
  const { isDark } = useTheme();
  const src = tradingViewSrc(symbol, isDark);
  return (
    <div className="h-[480px] rounded border border-gray-200 dark:border-zinc-800 overflow-hidden">
      <iframe
        key={src}
        src={src}
        title={`${symbol} TradingView chart`}
        loading="lazy"
        referrerPolicy="no-referrer"
        className="w-full h-full border-0"
      />
    </div>
  );
}
