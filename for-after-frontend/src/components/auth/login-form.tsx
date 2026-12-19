'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useForm } from 'react-hook-form';
import { FormError, PasswordField, TextField } from '@/components/shared/form-field';
import { Spinner } from '@/components/shared/states';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { useLogin } from '@/hooks/use-auth';
import { hasLocalDrafts } from '@/lib/local-drafts';
import { planReturn, takePlanIntent } from '@/lib/plan-intent';
import { queryKeys, type SessionEnded } from '@/lib/query/query-client';
import { loginSchema, type LoginValues } from '@/schemas/auth';

export function LoginForm() {
  const router = useRouter();
  const login = useLogin();
  // The server ended the session (not a sign-out): read once, before sign-in clears it.
  const qc = useQueryClient();
  const [ended] = useState(() => qc.getQueryData<SessionEnded>(queryKeys.sessionEnded));
  const [kept] = useState(() => !!ended && hasLocalDrafts(ended.userId));
  const form = useForm<LoginValues>({
    resolver: zodResolver(loginSchema),
    defaultValues: { email: '', password: '' },
  });
  const { errors } = form.formState;

  const onSubmit = form.handleSubmit((values) => {
    if (login.isPending) return;
    login.mutate(values, {
      onSuccess: (result) => {
        // Only the same account goes back to where it was; nothing is restored or submitted automatically.
        if (result.kind === 'customer') router.replace(takePlanIntent() ?? qc.getQueryData<string>(queryKeys.returnTo) ?? planReturn() ?? '/dashboard');
        else form.resetField('password');
      },
      onError: () => form.resetField('password'),
    });
  });

  return (
    <form onSubmit={onSubmit} noValidate className="grid gap-5">
      {login.data?.kind === 'admin_mfa_required' && (
        <Alert>
          <AlertTitle>Administrator account</AlertTitle>
          <AlertDescription>
            This account requires administrator sign-in.{' '}
            <Link href="/admin/login" className="font-semibold text-primary underline underline-offset-4">
              Go to the Admin Portal
            </Link>
          </AlertDescription>
        </Alert>
      )}
      {ended && (
        <Alert role="status">
          <AlertTitle>Your session ended</AlertTitle>
          <AlertDescription>
            {kept ? (
              <>
                <strong className="font-medium">Not saved to your account.</strong> This tab kept a temporary copy of
                changes that couldn&apos;t be saved. Sign in to the same account to review them. The copy may disappear
                when you close this tab, and it&apos;s removed if someone else signs in here.
              </>
            ) : (
              'Please sign in again to continue.'
            )}
          </AlertDescription>
        </Alert>
      )}
      <FormError error={login.error} />

      <fieldset disabled={login.isPending} className="grid gap-5">
        <TextField
          id="email"
          label="Email"
          type="email"
          autoComplete="username"
          inputMode="email"
          error={errors.email?.message}
          {...form.register('email')}
        />
        <PasswordField
          id="password"
          label="Password"
          autoComplete="current-password"
          error={errors.password?.message}
          {...form.register('password')}
        />
      </fieldset>

      <Button type="submit" size="lg" className="mt-1 w-full" disabled={login.isPending}>
        {login.isPending && <Spinner />}
        {login.isPending ? 'Signing in…' : 'Sign in'}
      </Button>
    </form>
  );
}
