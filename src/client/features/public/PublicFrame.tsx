import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { Logo } from '@/components/Logo';
import { buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';

/** The header and footer of the pages anyone can open: the landing page, the terms and the privacy notice. */
export function PublicFrame({ children, signedIn = false }: { children: ReactNode; signedIn?: boolean }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <header className="bg-background/90 sticky top-0 z-10 border-b backdrop-blur">
        <div className="mx-auto flex h-14 w-full max-w-5xl items-center justify-between gap-4 px-4">
          <Link to="/" aria-label="Rawi home">
            <Logo />
          </Link>
          <nav className="flex items-center gap-tight">
            {signedIn ? (
              <Link to="/" className={buttonVariants({ size: 'md' })}>
                Open your workspace
              </Link>
            ) : (
              <>
                <Link to="/sign-in" className={buttonVariants({ variant: 'ghost', size: 'md' })}>
                  Sign in
                </Link>
                <Link to="/sign-in" className={buttonVariants({ size: 'md' })}>
                  Get started
                </Link>
              </>
            )}
          </nav>
        </div>
      </header>
      <main className="flex-1">{children}</main>
      <footer className="border-t">
        <div className="text-muted-foreground mx-auto flex w-full max-w-5xl flex-wrap items-center justify-between gap-x-6 gap-y-2 px-4 py-6 text-sm">
          <span>Rawi, a study workspace built on your own course materials.</span>
          <nav className="flex gap-4">
            <FooterLink to="/terms">Terms</FooterLink>
            <FooterLink to="/privacy">Privacy</FooterLink>
          </nav>
        </div>
      </footer>
    </div>
  );
}

const FooterLink = ({ to, children }: { to: string; children: ReactNode }) => (
  <Link to={to} className={cn('hover:text-foreground underline-offset-4 hover:underline')}>
    {children}
  </Link>
);
