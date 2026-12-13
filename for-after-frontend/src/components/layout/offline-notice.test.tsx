import { onlineManager } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { OfflineNotice } from './offline-notice';

describe('OfflineNotice', () => {
  afterEach(() => act(() => onlineManager.setOnline(true)));

  it('says so while offline (saves are paused, not lost) and clears when back online', () => {
    render(<OfflineNotice />);
    const region = screen.getByRole('status');
    expect(region).toBeEmptyDOMElement();
    act(() => onlineManager.setOnline(false));
    expect(region).toHaveTextContent("You're offline. What you've typed is kept");
    act(() => onlineManager.setOnline(true));
    expect(region).toBeEmptyDOMElement();
  });
});
