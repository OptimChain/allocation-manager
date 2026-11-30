import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { ThemeProvider } from '../contexts/ThemeContext';
import DeskPage from './DeskPage';
import StrategiesPage from './StrategiesPage';

jest.mock('recharts', () => {
  const Original = jest.requireActual('recharts');
  return {
    ...Original,
    ResponsiveContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    ComposedChart: ({ children }: { children: React.ReactNode }) => <svg>{children}</svg>,
    Line: () => null,
    Scatter: () => null,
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

function Where() {
  const { pathname } = useLocation();
  return <p data-testid="where">{pathname}</p>;
}

function renderAt(url: string) {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <ThemeProvider>
        <Where />
        <Routes>
          <Route path="/desk/:symbol?" element={<DeskPage />} />
          <Route path="/strategies" element={<StrategiesPage />} />
        </Routes>
      </ThemeProvider>
    </MemoryRouter>
  );
}

describe('desk route', () => {
  it('selects the symbol in the path', () => {
    renderAt('/desk/NBIS');
    expect(screen.getByRole('tab', { name: 'NBIS' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tab', { name: 'MU' }).getAttribute('aria-selected')).toBe('false');
  });

  it('moves the location when another symbol is picked', () => {
    renderAt('/desk/NBIS');
    fireEvent.click(screen.getByRole('tab', { name: 'MU' }));
    expect(screen.getByTestId('where').textContent).toBe('/desk/MU');
    expect(screen.getByRole('tab', { name: 'MU' }).getAttribute('aria-selected')).toBe('true');
  });

  it('redirects the old strategies deep link to the desk', () => {
    renderAt('/strategies?tab=volatility-puts&symbol=MU');
    expect(screen.getByTestId('where').textContent).toBe('/desk/MU');
    expect(screen.getByRole('tab', { name: 'MU' }).getAttribute('aria-selected')).toBe('true');
  });

  it('redirects the old tab without a symbol to /desk', () => {
    renderAt('/strategies?tab=volatility-puts');
    expect(screen.getByTestId('where').textContent).toBe('/desk');
  });
});
