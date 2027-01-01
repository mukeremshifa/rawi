import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { PublicFrame } from './PublicFrame';

/**
 * The terms and the privacy notice. Every statement here must stay true of the code, like the data
 * note in Settings: update both with any change to sign-in, storage, AI routes or deletion.
 *
 * `reviewed` stays false until the owner has filled in the contact address and had both pages
 * reviewed, and the pages say they are a draft until then.
 */
const LEGAL = { updated: '1 January 2027', contact: '', reviewed: false };

function LegalPage({ title, signedIn, children }: { title: string; signedIn: boolean; children: ReactNode }) {
  return (
    <PublicFrame signedIn={signedIn}>
      <article className="mx-auto flex w-full max-w-prose flex-col gap-snug px-4 py-12 text-base">
        <h1 className="font-serif text-2xl font-medium tracking-tight">{title}</h1>
        <p className="text-muted-foreground text-sm">Last updated {LEGAL.updated}</p>
        {!LEGAL.reviewed && (
          <p className="bg-warning-subtle text-warning-text rounded-md px-3 py-2 text-sm">
            This is a draft. It has not been reviewed yet and may change before Rawi opens to everyone.
          </p>
        )}
        {children}
        <H2>Contact</H2>
        <p>
          {LEGAL.contact
            ? `Questions about this page go to ${LEGAL.contact}.`
            : 'A contact address for questions about this page will be added here before Rawi opens to everyone.'}
        </p>
      </article>
    </PublicFrame>
  );
}

const H2 = ({ children }: { children: ReactNode }) => (
  <h2 className="text-md mt-4 font-semibold tracking-tight">{children}</h2>
);
const List = ({ children }: { children: ReactNode }) => (
  <ul className="flex list-disc flex-col gap-1.5 pl-5">{children}</ul>
);
const Inline = ({ to, children }: { to: string; children: ReactNode }) => (
  <Link to={to} className="text-primary-text underline-offset-4 hover:underline">
    {children}
  </Link>
);

export function Terms({ signedIn }: { signedIn: boolean }) {
  return (
    <LegalPage title="Terms of use" signedIn={signedIn}>
      <p>
        These terms cover your use of Rawi, a study workspace that works from the course materials you add. By creating
        an account you agree to them. How Rawi handles your data is set out in the{' '}
        <Inline to="/privacy">privacy notice</Inline>.
      </p>
      <H2>Your account</H2>
      <List>
        <li>You sign in with Google or with a code sent to your email. Keep access to that account or inbox safe.</li>
        <li>An account is for one person. Do not share it or sign in as someone else.</li>
        <li>You must be old enough to agree to these terms where you live.</li>
      </List>
      <H2>Your materials</H2>
      <List>
        <li>
          What you upload or write stays yours. You let Rawi store and process it only to run the service for you, such
          as building your outline, answering your questions and writing practice for you.
        </li>
        <li>
          Upload only material you have the right to use for your own study, such as your course slides, readings and
          notes.
        </li>
        <li>Your workspace is private. Nothing in it is shown to other students or to your instructors.</li>
      </List>
      <H2>AI and your studies</H2>
      <List>
        <li>
          Rawi uses AI models to explain, mark and plan. They can be wrong. Check important points against your
          materials and your instructors, especially before an exam.
        </li>
        <li>
          Follow your institution&apos;s rules on using AI. Rawi is for learning the material, not for producing work
          you hand in as your own.
        </li>
      </List>
      <H2>Fair use</H2>
      <p>
        Do not try to break, overload or get around the limits of the service, reach other people&apos;s data, or use
        Rawi to store or share unlawful material. Requests are limited per minute to keep the service fair, and an
        account that abuses it can be suspended.
      </p>
      <H2>The service</H2>
      <p>
        Rawi is new and changes often. Features may be added, changed or removed, and the service can be unavailable at
        times. It is provided as it is, without a promise that it will always work or suit a particular purpose, to the
        extent the law allows.
      </p>
      <H2>Ending your use</H2>
      <p>
        You can stop at any time. Settings, Your data, Delete account removes your account and everything in it at once.
        When these terms change in a way that matters, Rawi asks you to agree again before you continue.
      </p>
    </LegalPage>
  );
}

export function Privacy({ signedIn }: { signedIn: boolean }) {
  return (
    <LegalPage title="Privacy notice" signedIn={signedIn}>
      <p>
        This notice says what Rawi keeps about you, where it goes, and how to delete it. Rawi keeps only what it needs
        to run your workspace, and never sells your data or shows it to advertisers.
      </p>
      <H2>What Rawi keeps</H2>
      <List>
        <li>
          Your name and email address. If you sign in with Google, also your Google picture. Nothing else is read from
          your Google account.
        </li>
        <li>The materials you upload, and what Rawi reads from them: sections, summaries, terms and questions.</li>
        <li>
          Your answers and how they were marked, your tutor conversations and notes, your plan, your goals, and every
          step the Rawi agent takes for you.
        </li>
        <li>
          A record of each AI request: which service, how long it took and what it cost, and for a streamed or rejected
          reply, the start of what the model wrote, so a reply cut off midway can be recovered.
        </li>
      </List>
      <H2>Where it goes</H2>
      <List>
        <li>Your account and study records are kept in a Neon Postgres database, and your files in Cloudflare R2.</li>
        <li>The app runs on Cloudflare, which also sends the sign-in codes you ask for by email.</li>
        <li>
          Every AI request passes through OpenRouter, which keeps no copy of it, and goes only to services that keep no
          copy either.
        </li>
        <li>
          Anything you write, such as tutor questions and answers, goes only to AI models on Amazon Bedrock, and when
          those are unavailable on Decart, both in the United States.
        </li>
        <li>
          Your course materials are converted by Datalab, and read by AI models on Amazon Bedrock and Microsoft Azure,
          and when those are unavailable on Fireworks, DeepInfra or Decart.
        </li>
        <li>Nothing is sold, shown to advertisers, or shared with your instructors or classmates.</li>
      </List>
      <H2>Cookies</H2>
      <p>
        Rawi sets only the cookies that keep you signed in and connect you to your workspace. There are no advertising
        or tracking cookies, and no analytics.
      </p>
      <H2>How long it is kept</H2>
      <p>
        Everything above is kept until you delete it or your account. Server logs hold a request ID and an error code,
        never your materials or messages, and are kept by Cloudflare for a few days.
      </p>
      <H2>Deleting it</H2>
      <p>
        Settings, Your data, Delete account removes your account, everything listed above and your files at once. It
        cannot be undone. Your Google account itself is not affected.
      </p>
    </LegalPage>
  );
}
