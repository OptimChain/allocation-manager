import { lazy, Suspense, useState } from 'react';
import { BrowserRouter as Router, Routes, Route, Link, Navigate, useLocation } from 'react-router-dom';
import { Bitcoin, LayoutDashboard, GitCompare, TrendingUp, FlaskConical, Moon, Sun, Menu, X, Settings, Layers, PieChart, Newspaper, Target, Radio } from 'lucide-react';
import { ThemeProvider, useTheme, FontMode } from './contexts/ThemeContext';

import LandingPage from './pages/LandingPage';

// Route-level code splitting: each page (and its recharts / 3D surface /
// static financials payload) loads on first visit instead of in the entry bundle.
const DashboardPage = lazy(() => import('./pages/DashboardPage'));
const ComparePage = lazy(() => import('./pages/ComparePage'));
const TradePage = lazy(() => import('./pages/TradePage'));
const PnLAllocationPage = lazy(() => import('./pages/PnLAllocationPage'));
const StrategiesPage = lazy(() => import('./pages/StrategiesPage'));
const ConfigurePage = lazy(() => import('./pages/ConfigurePage'));
const MarketDepthPage = lazy(() => import('./pages/MarketDepthPage'));
const NewsPage = lazy(() => import('./pages/NewsPage'));
const TickerPnLPage = lazy(() => import('./pages/TickerPnLPage'));
const DeskPage = lazy(() => import('./pages/DeskPage'));

function PageFallback() {
  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
      <div className="animate-pulse h-8 w-48 rounded bg-gray-200 dark:bg-zinc-800" />
    </div>
  );
}

const FONT_LABELS: Record<FontMode, string> = {
  clean: 'Aa',
  serif: 'Ff',
  hacker: '</>',
};

/** Where the site root lands. */
export const HOME_PATH = '/ticker/NBIS';

const NAV_ITEMS = [
  { to: '/dashboard', icon: LayoutDashboard, label: 'Dashboard' },
  { to: '/compare', icon: GitCompare, label: 'Compare' },
  { to: '/trade', icon: TrendingUp, label: 'Trade' },
  { to: '/depth', icon: Layers, label: 'Depth' },
  { to: '/news', icon: Newspaper, label: 'News' },
  { to: '/pnl-allocation', icon: PieChart, label: 'P&L' },
  { to: '/ticker/NBIS', icon: Target, label: 'Ticker' },
  { to: '/desk', icon: Radio, label: 'Desk' },
  { to: '/strategies', icon: FlaskConical, label: 'Strategies' },
  { to: '/configure', icon: Settings, label: 'Configure' },
];

/** Exact match, except /ticker/* and /desk/* which stay active whichever symbol is open. */
function isNavActive(pathname: string, to: string): boolean {
  if (to.startsWith('/ticker/')) return pathname.startsWith('/ticker');
  if (to === '/desk') return pathname === '/desk' || pathname.startsWith('/desk/');
  return pathname === to;
}

function AppShell() {
  const { isDark, toggle, font, cycleFont } = useTheme();
  const [mobileOpen, setMobileOpen] = useState(false);
  const location = useLocation();

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-black flex flex-col">
      <header className="sticky top-0 z-50 bg-white dark:bg-zinc-950 border-b border-gray-200 dark:border-zinc-900">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 h-14 flex items-center gap-6">
          <Link to="/" className="flex items-center gap-2 shrink-0">
            <Bitcoin className="h-5 w-5 text-gray-900 dark:text-white" />
            <span className="text-base font-semibold text-gray-900 dark:text-white tracking-tight whitespace-nowrap">
              Systemmatic BTC
            </span>
          </Link>

          <nav aria-label="Primary" className="hidden xl:flex items-center gap-5 min-w-0">
            {NAV_ITEMS.map(({ to, label }) => {
              const isActive = isNavActive(location.pathname, to);
              return (
                <Link
                  key={to}
                  to={to}
                  aria-current={isActive ? 'page' : undefined}
                  className={`text-sm font-medium whitespace-nowrap border-b pb-0.5 transition-colors ${
                    isActive
                      ? 'text-gray-900 dark:text-white border-gray-900 dark:border-white'
                      : 'text-gray-400 dark:text-zinc-500 border-transparent hover:text-gray-700 dark:hover:text-zinc-300'
                  }`}
                >
                  {label}
                </Link>
              );
            })}
          </nav>

          <div className="flex items-center gap-1 ml-auto shrink-0">
            <button
              onClick={cycleFont}
              className="px-2 py-1 rounded text-xs font-medium text-gray-500 dark:text-zinc-400 hover:text-gray-900 dark:hover:text-white hover:bg-gray-100 dark:hover:bg-zinc-900 transition-colors"
              aria-label="Cycle font"
              title={`Font: ${font}`}
            >
              {FONT_LABELS[font]}
            </button>
            <button
              onClick={toggle}
              className="p-1.5 rounded text-gray-500 dark:text-zinc-400 hover:text-gray-900 dark:hover:text-white hover:bg-gray-100 dark:hover:bg-zinc-900 transition-colors"
              aria-label="Toggle dark mode"
            >
              {isDark ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            </button>
            <button
              onClick={() => setMobileOpen((o) => !o)}
              className="xl:hidden p-1.5 rounded text-gray-500 dark:text-zinc-400 hover:text-gray-900 dark:hover:text-white hover:bg-gray-100 dark:hover:bg-zinc-900 transition-colors"
              aria-label="Toggle menu"
              aria-expanded={mobileOpen}
            >
              {mobileOpen ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}
            </button>
          </div>
        </div>

        {mobileOpen && (
          <nav
            aria-label="Menu"
            className="xl:hidden border-t border-gray-100 dark:border-zinc-900 bg-white dark:bg-zinc-950"
          >
            <div className="max-w-7xl mx-auto px-2 sm:px-4 lg:px-6 py-2 grid grid-cols-2 sm:grid-cols-3 gap-1">
              {NAV_ITEMS.map(({ to, icon: Icon, label }) => {
                const isActive = isNavActive(location.pathname, to);
                return (
                  <Link
                    key={to}
                    to={to}
                    onClick={() => setMobileOpen(false)}
                    aria-current={isActive ? 'page' : undefined}
                    className={`flex items-center gap-3 px-3 py-3 rounded text-sm font-medium transition-colors ${
                      isActive
                        ? 'text-gray-900 dark:text-white bg-gray-100 dark:bg-zinc-900'
                        : 'text-gray-500 dark:text-zinc-400 hover:text-gray-900 dark:hover:text-white hover:bg-gray-50 dark:hover:bg-zinc-900'
                    }`}
                  >
                    <Icon className="w-4 h-4 shrink-0" />
                    {label}
                  </Link>
                );
              })}
            </div>
          </nav>
        )}
      </header>

      <main className="flex-1">
        <Suspense fallback={<PageFallback />}>
          <Routes>
            <Route path="/dashboard" element={<DashboardPage />} />
            <Route path="/compare" element={<ComparePage />} />
            <Route path="/trade" element={<TradePage />} />
            <Route path="/depth" element={<MarketDepthPage />} />
            <Route path="/news" element={<NewsPage />} />
            <Route path="/pnl-allocation" element={<PnLAllocationPage />} />
            <Route path="/ticker" element={<TickerPnLPage />} />
            <Route path="/ticker/:symbol" element={<TickerPnLPage />} />
            <Route path="/configure" element={<ConfigurePage />} />
            <Route path="/desk/:symbol?" element={<DeskPage />} />
            <Route path="/strategies" element={<StrategiesPage />} />
          </Routes>
        </Suspense>
      </main>

      <footer className="bg-white dark:bg-zinc-950 border-t border-gray-100 dark:border-zinc-900 mt-auto">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6">
          <p className="text-center text-xs text-gray-400 dark:text-zinc-500">
            Data provided by{' '}
            <a
              href="https://twelvedata.com/"
              target="_blank"
              rel="noopener noreferrer"
              className="text-gray-500 dark:text-zinc-400 hover:underline"
            >
              Twelve Data
            </a>
            {', '}
            <a
              href="https://polygon.io/"
              target="_blank"
              rel="noopener noreferrer"
              className="text-gray-500 dark:text-zinc-400 hover:underline"
            >
              Polygon.io
            </a>
            {' & '}
            <a
              href="https://www.coindesk.com/"
              target="_blank"
              rel="noopener noreferrer"
              className="text-gray-500 dark:text-zinc-400 hover:underline"
            >
              CoinDesk
            </a>
          </p>
        </div>
      </footer>
    </div>
  );
}

export function App() {
  return (
    <ThemeProvider>
      <Router>
        <Routes>
          <Route path="/" element={<Navigate to={HOME_PATH} replace />} />
          <Route path="/assets" element={<LandingPage />} />
          <Route path="/*" element={<AppShell />} />
        </Routes>
      </Router>
    </ThemeProvider>
  );
}
