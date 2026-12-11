import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@tanstack/react-router', () => ({ useRouter: () => ({ invalidate: vi.fn() }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import { ErrorFallback } from './error';

describe('ErrorFallback', () => {
  it('renders the message of an Error', () => {
    render(<ErrorFallback error={new Error('Something failed')} />);

    expect(screen.getByText('Something failed')).toBeInTheDocument();
  });

  it('renders a non-Error value as a string', () => {
    render(<ErrorFallback error="Unexpected failure" />);

    expect(screen.getByText('Unexpected failure')).toBeInTheDocument();
  });
});
