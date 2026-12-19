import { render, screen, waitFor } from '@testing-library/react';
import { App, HOME_PATH } from './App';

jest.mock('./pages/TickerPnLPage', () => ({
  __esModule: true,
  default: () => <div>ticker page</div>,
}));

describe('site root', () => {
  it('lands on the NBIS ticker page', async () => {
    window.history.pushState({}, '', '/');
    render(<App />);
    await waitFor(() => expect(window.location.pathname).toBe('/ticker/NBIS'));
    expect(HOME_PATH).toBe('/ticker/NBIS');
    expect(await screen.findByText('ticker page')).toBeTruthy();
  });

  it('keeps the asset picker at /assets', async () => {
    window.history.pushState({}, '', '/assets');
    render(<App />);
    expect(await screen.findByRole('link', { name: /nebius/i })).toBeTruthy();
  });
});
