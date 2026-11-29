import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangleIcon } from 'lucide-react';

import { Logo } from '@/components/Logo';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { authClient } from '@/lib/api';

/** A centred column for the screens before the workspace opens. */
function Frame({ children }: { children: ReactNode }) {
  return (
    <main className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div className="mx-auto flex w-full max-w-sm flex-1 flex-col justify-center gap-section px-4 py-12">
        <Link to="/" className="self-start" aria-label="Rawi home">
          <Logo />
        </Link>
        {children}
      </div>
      <p className="text-muted-foreground flex flex-wrap justify-center gap-x-4 px-4 pb-6 text-center text-sm">
        <span>Your courses, practice and plans, in one private workspace.</span>
        <Link to="/terms" className="hover:text-foreground">
          Terms
        </Link>
        <Link to="/privacy" className="hover:text-foreground">
          Privacy
        </Link>
      </p>
    </main>
  );
}

const GoogleMark = () => (
  <svg viewBox="0 0 24 24" className="size-4" aria-hidden>
    <path
      fill="#4285F4"
      d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.77h3.57c2.08-1.92 3.27-4.74 3.27-8.1z"
    />
    <path
      fill="#34A853"
      d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84A11 11 0 0 0 12 23z"
    />
    <path
      fill="#FBBC05"
      d="M5.84 14.09A6.6 6.6 0 0 1 5.5 12c0-.73.13-1.43.34-2.09V7.07H2.18A11 11 0 0 0 1 12c0 1.78.43 3.46 1.18 4.93l3.66-2.84z"
    />
    <path
      fill="#EA4335"
      d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1A11 11 0 0 0 2.18 7.07l3.66 2.84C6.71 7.31 9.14 5.38 12 5.38z"
    />
  </svg>
);

const Alert = ({ children }: { children: ReactNode }) => (
  <p role="alert" className="text-danger-text flex items-start gap-1.5 text-sm">
    <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
    {children}
  </p>
);

/** What a failed code request or check means, in the student's terms. */
function codeError(status: number | undefined, code: string | undefined, sending: boolean) {
  if (status === 429) return 'Too many attempts. Wait a minute and try again.';
  if (sending)
    return status === 503
      ? 'Email sign-in is not available right now. Continue with Google instead.'
      : 'The code could not be sent. Check the address and try again.';
  if (code === 'TOO_MANY_ATTEMPTS') return 'Too many wrong codes. Ask for a new one.';
  return 'That code is wrong or has expired. Check it, or ask for a new one.';
}

/** Whether this deployment can send sign-in codes. Read once per page load. */
let emailAvailable: Promise<boolean> | undefined;
function useEmailSignIn() {
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    emailAvailable ??= fetch('/api/status')
      .then(r => r.json() as Promise<{ emailSignIn?: boolean }>)
      .then(s => !!s.emailSignIn)
      .catch(() => false);
    void emailAvailable.then(setAvailable);
  }, []);
  return available;
}

export function SignInScreen({
  busy,
  error,
  onSignIn,
  onSignedIn,
}: {
  busy: boolean;
  error: string;
  onSignIn: () => void;
  onSignedIn: () => void;
}) {
  const emailSignIn = useEmailSignIn();
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [step, setStep] = useState<'email' | 'code'>('email');
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState('');
  const [sent, setSent] = useState('');
  const send = async () => {
    setSending(true);
    setProblem('');
    const { error } = await authClient.emailOtp.sendVerificationOtp({ email: email.trim(), type: 'sign-in' });
    setSending(false);
    if (error) return setProblem(codeError(error.status, error.code, true));
    setCode('');
    setStep('code');
    setSent(`We sent a code to ${email.trim()}. It works for 10 minutes.`);
  };
  const check = async () => {
    setSending(true);
    setProblem('');
    const { error } = await authClient.signIn.emailOtp({ email: email.trim(), otp: code.trim() });
    if (error) {
      setSending(false);
      return setProblem(codeError(error.status, error.code, false));
    }
    onSignedIn();
  };
  return (
    <Frame>
      <div className="flex flex-col gap-2">
        <h1 className="font-serif text-2xl leading-tight font-medium tracking-tight">
          {step === 'code' ? 'Check your email' : 'Sign in to Rawi'}
        </h1>
        <p className="text-muted-foreground text-md">
          {step === 'code'
            ? sent
            : 'Use your Google account or your email. A new account starts empty, ready for your first course.'}
        </p>
      </div>
      {step === 'email' ? (
        <div className="flex flex-col gap-snug">
          <Button size="lg" variant="secondary" loading={busy} onClick={onSignIn} className="w-full">
            {!busy && <GoogleMark />}Continue with Google
          </Button>
          {error && <Alert>{error}</Alert>}
          {emailSignIn && (
            <>
              <div className="text-muted-foreground flex items-center gap-3 text-sm" aria-hidden>
                <span className="bg-border h-px flex-1" />
                or
                <span className="bg-border h-px flex-1" />
              </div>
              <form
                className="flex flex-col gap-snug"
                onSubmit={e => {
                  e.preventDefault();
                  void send();
                }}
              >
                <Field label="Email">
                  <Input
                    type="email"
                    required
                    autoComplete="email"
                    inputMode="email"
                    value={email}
                    onChange={e => setEmail(e.target.value)}
                  />
                </Field>
                <Button size="lg" type="submit" loading={sending} disabled={!email.includes('@')} className="w-full">
                  Email me a sign-in code
                </Button>
              </form>
            </>
          )}
          {problem && <Alert>{problem}</Alert>}
        </div>
      ) : (
        <form
          className="flex flex-col gap-snug"
          onSubmit={e => {
            e.preventDefault();
            void check();
          }}
        >
          <Field label="Sign-in code">
            <Input
              autoFocus
              required
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]{6}"
              maxLength={6}
              value={code}
              onChange={e => setCode(e.target.value.replace(/\D/g, ''))}
              className="font-mono tracking-[0.3em]"
            />
          </Field>
          <Button size="lg" type="submit" loading={sending} disabled={code.length !== 6} className="w-full">
            Sign in
          </Button>
          {problem && <Alert>{problem}</Alert>}
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            <Button variant="link" type="button" disabled={sending} onClick={() => void send()}>
              Send a new code
            </Button>
            <Button
              variant="link"
              type="button"
              onClick={() => {
                setStep('email');
                setProblem('');
              }}
            >
              Use a different email
            </Button>
          </div>
        </form>
      )}
      <p className="text-muted-foreground text-sm">
        By continuing you agree to the{' '}
        <Link to="/terms" className="text-primary-text underline-offset-4 hover:underline">
          Terms
        </Link>{' '}
        and the{' '}
        <Link to="/privacy" className="text-primary-text underline-offset-4 hover:underline">
          Privacy notice
        </Link>
        .
      </p>
    </Frame>
  );
}

export function UnavailableScreen({ busy, error, onRetry }: { busy: boolean; error: string; onRetry: () => void }) {
  return (
    <Frame>
      <div className="flex flex-col gap-2">
        <h1 className="font-serif text-2xl leading-tight font-medium tracking-tight">
          Your workspace can't be reached
        </h1>
        <p className="text-muted-foreground text-md">
          {error || 'The connection to your account failed.'} Nothing has been lost.
        </p>
      </div>
      <Button size="lg" loading={busy} onClick={onRetry} className="w-full sm:w-auto sm:self-start">
        Try again
      </Button>
    </Frame>
  );
}

/** While the session is checked. Shaped like the shell so nothing jumps. */
export function CheckingScreen() {
  return (
    <div className="flex min-h-0 flex-1" role="status" aria-busy>
      <span className="sr-only">Opening your workspace</span>
      <div className="bg-surface hidden w-60 shrink-0 flex-col gap-3 border-r p-4 lg:flex">
        <Skeleton className="h-6 w-3/4" />
        <Skeleton className="h-4 w-1/2" />
        <Skeleton className="h-4 w-2/3" />
        <Skeleton className="h-4 w-1/2" />
      </div>
      <div className="flex flex-1 flex-col gap-4 p-8">
        <Skeleton className="h-6 w-1/3" />
        <Skeleton className="h-4 w-2/3" />
        <Skeleton className="h-4 w-1/2" />
      </div>
    </div>
  );
}

/** Shown above every page when the connection check after sign-in fails. */
export function ConnectionBanner({ message, busy, onRetry }: { message: string; busy: boolean; onRetry: () => void }) {
  return (
    <div
      role="alert"
      className="bg-warning-subtle text-warning-text flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-4 py-2 text-sm"
    >
      <span className="min-w-0 flex-1">{message}</span>
      <Button variant="secondary" size="sm" loading={busy} onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}
