import { render, screen } from '@testing-library/react';
import App from './App';

test('renders the knowledge library tabs', () => {
  render(<App />);
  expect(screen.getAllByText(/Typologies/i).length).toBeGreaterThan(0);
  expect(screen.getAllByText(/Indicators/i).length).toBeGreaterThan(0);
});
