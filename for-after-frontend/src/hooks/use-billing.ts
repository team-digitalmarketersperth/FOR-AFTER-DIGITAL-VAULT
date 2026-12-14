'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { billingApi, type BillingStatus, type CheckoutOption } from '@/lib/api/billing';
import type { ApiError } from '@/lib/api/errors';
import { queryKeys } from '@/lib/query/query-client';

/** Always fresh: access can change from a webhook at any time. */
export const useBilling = (refetchInterval?: number | false) =>
  useQuery<BillingStatus, ApiError>({
    queryKey: queryKeys.billing,
    queryFn: ({ signal }) => billingApi.status(signal),
    staleTime: 0,
    refetchInterval,
  });

export function useStartTrial() {
  const qc = useQueryClient();
  return useMutation<BillingStatus, ApiError, void>({
    mutationFn: () => billingApi.startTrial(),
    onSuccess: (status) => qc.setQueryData(queryKeys.billing, status),
  });
}

/** Leaves for Stripe-hosted pages; access only changes once Stripe tells the server. */
export function useBillingRedirect(kind: 'checkout' | 'portal') {
  const qc = useQueryClient();
  return useMutation<{ url: string }, ApiError, CheckoutOption | void>({
    mutationFn: (option) => (kind === 'checkout' ? billingApi.checkout(option as CheckoutOption) : billingApi.portal()),
    onSuccess: ({ url }) => window.location.assign(url),
    // A 409 means the server found a subscription (possibly before its webhook): re-read the plan state it stored.
    onError: (err) => {
      if (err.status === 409) void qc.invalidateQueries({ queryKey: queryKeys.billing });
    },
  });
}
