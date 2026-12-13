'use client';

import { onlineManager } from '@tanstack/react-query';
import { WifiOff } from 'lucide-react';
import { useSyncExternalStore } from 'react';

/**
 * Offline, React Query pauses saves (networkMode 'online'): the button stays busy and nothing is sent until the
 * connection returns, when they resume. Without this the person sees only a disabled button. The status region is
 * always rendered so screen readers announce the change.
 */
export function OfflineNotice() {
  const online = useSyncExternalStore(onlineManager.subscribe.bind(onlineManager), () => onlineManager.isOnline(), () => true);
  return (
    <div role="status" className={online ? 'sr-only' : 'mb-6'}>
      {!online && (
        <p className="flex items-start gap-2 rounded-lg bg-warning/10 px-4 py-3 text-sm text-warning">
          <WifiOff aria-hidden strokeWidth={1.5} className="mt-0.5 size-4 shrink-0" />
          You&apos;re offline. What you&apos;ve typed is kept, and anything you save is sent when you&apos;re back online, as long as this page stays
          open.
        </p>
      )}
    </div>
  );
}
