'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { useRouter } from 'next/navigation';
import { useForm } from 'react-hook-form';
import { FormError, PasswordField, TextField } from '@/components/shared/form-field';
import { Spinner } from '@/components/shared/states';
import { Button } from '@/components/ui/button';
import { useRegister } from '@/hooks/use-auth';
import { PASSWORD_HINT, registerSchema, type RegisterValues } from '@/schemas/auth';

function PolicyLink({ href, children }: { href: string; children: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="rounded-sm font-semibold text-primary underline underline-offset-4 outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
    >
      {children}
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}

export function RegisterForm() {
  const router = useRouter();
  const registerUser = useRegister();
  const form = useForm<RegisterValues>({
    resolver: zodResolver(registerSchema),
    defaultValues: { firstName: '', lastName: '', email: '', password: '', productNews: false },
  });
  const { errors } = form.formState;

  const onSubmit = form.handleSubmit((values) => {
    if (registerUser.isPending) return;
    // POST /auth/register answers the same whether or not the email already
    // has an account (PROD-006) and never signs in: the next step is the
    // emailed link. The flag carries no personal data.
    registerUser.mutate(values, {
      onSuccess: () => router.replace('/login?registered=1'),
    });
  });

  return (
    <form onSubmit={onSubmit} noValidate className="grid gap-5">
      <FormError error={registerUser.error} />

      <fieldset disabled={registerUser.isPending} className="grid gap-5">
        <div className="grid gap-5 sm:grid-cols-2">
          <TextField
            id="firstName"
            label="First name"
            autoComplete="given-name"
            error={errors.firstName?.message}
            {...form.register('firstName')}
          />
          <TextField
            id="lastName"
            label="Last name"
            autoComplete="family-name"
            error={errors.lastName?.message}
            {...form.register('lastName')}
          />
        </div>
        <TextField
          id="email"
          label="Email"
          type="email"
          autoComplete="email"
          inputMode="email"
          error={errors.email?.message}
          {...form.register('email')}
        />
        <PasswordField
          id="password"
          label="Password"
          autoComplete="new-password"
          hint={PASSWORD_HINT}
          error={errors.password?.message}
          {...form.register('password')}
        />
        {/* Marketing consent: optional and never pre-ticked. This text is evidence: when it changes, change
            productNewsWording in lib/api/auth.ts as described there. */}
        <label className="flex cursor-pointer items-start gap-3">
          <input
            type="checkbox"
            aria-describedby="product-news-hint"
            className="mt-1 size-4 shrink-0 accent-primary"
            {...form.register('productNews')}
          />
          <span className="grid gap-1">
            <span>Email me news, product updates and offers from For After</span>
            <span id="product-news-hint" className="text-sm text-foreground-muted">
              Optional. You can turn this off in Account settings or unsubscribe from any of these emails.
            </span>
          </span>
        </label>
      </fieldset>

      <Button type="submit" size="lg" className="mt-1 w-full" disabled={registerUser.isPending}>
        {registerUser.isPending && <Spinner />}
        {registerUser.isPending ? 'Creating your account…' : 'Create account'}
      </Button>

      {/* Information only: no acceptance. A new tab keeps what has been typed. */}
      <p className="text-sm text-foreground-muted">
        Read our <PolicyLink href="https://forafter.com.au/terms-conditions/">Terms and Conditions</PolicyLink> and{' '}
        <PolicyLink href="https://forafter.com.au/privacy-policy/">Privacy Policy</PolicyLink>.
      </p>
    </form>
  );
}
