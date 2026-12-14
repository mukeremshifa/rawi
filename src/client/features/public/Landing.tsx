import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import {
  BotIcon,
  CalendarDaysIcon,
  FileTextIcon,
  LanguagesIcon,
  ListChecksIcon,
  MessageSquareQuoteIcon,
  ShieldCheckIcon,
  TrendingUpIcon,
} from 'lucide-react';

import { buttonVariants } from '@/components/ui/button';
import { PublicFrame } from './PublicFrame';

/**
 * What a visitor sees before signing in. Every claim here must stay true of the product: update it
 * with any change to what the tutor, practice, planner or data handling do.
 */
export function Landing() {
  return (
    <PublicFrame>
      <section className="mx-auto grid w-full max-w-5xl items-center gap-10 px-4 py-14 md:grid-cols-[1.1fr_1fr] md:py-20">
        <div className="flex flex-col gap-5">
          <h1 className="font-serif text-[2.25rem] leading-[1.15] font-medium tracking-tight sm:text-5xl sm:leading-[1.1]">
            Study from your own course materials, with a tutor that shows its sources.
          </h1>
          <p className="text-muted-foreground max-w-prose text-md">
            Upload your slides, readings and syllabus. Rawi turns them into a study plan: your topics in order, each
            with the sections that teach it and a short quiz, and a plan for what to study before each exam.
          </p>
          <div className="flex flex-wrap gap-tight">
            <Link to="/sign-in" className={buttonVariants({ size: 'lg' })}>
              Get started
            </Link>
            <a href="#how" className={buttonVariants({ variant: 'secondary', size: 'lg' })}>
              See how it works
            </a>
          </div>
        </div>
        <ExampleReply />
      </section>

      <section id="how" className="bg-surface scroll-mt-14 border-y">
        <div className="mx-auto w-full max-w-5xl px-4 py-14">
          <h2 className="font-serif text-xl font-medium tracking-tight">How it works</h2>
          <ol className="mt-6 grid gap-6 md:grid-cols-3">
            <Step n={1} title="Add your materials">
              PDF, Word and PowerPoint files, or pasted text. Rawi reads them into sections and builds your course
              outline from the syllabus, with the topics and dates it finds.
            </Step>
            <Step n={2} title="Learn with a tutor that cites">
              Ask about any topic. Answers come from your materials and name the passage they rely on. When your
              materials do not cover a question, the tutor says so. A topic with no reading yet is explained from
              general knowledge and labelled that way.
            </Step>
            <Step n={3} title="Follow your study plan">
              Work through your topics in order: read what your materials say about each one, then answer a short quiz.
              Missed sections come back for review, and a daily streak keeps you going.
            </Step>
          </ol>
        </div>
      </section>

      <section className="mx-auto w-full max-w-5xl px-4 py-14">
        <h2 className="font-serif text-xl font-medium tracking-tight">Everything for one course, in one place</h2>
        <div className="mt-6 grid gap-x-8 gap-y-7 sm:grid-cols-2 lg:grid-cols-3">
          <Feature icon={FileTextIcon} title="A reader for every material">
            Read your materials in clean sections, with the terms and summaries Rawi finds in them.
          </Feature>
          <Feature icon={MessageSquareQuoteIcon} title="Grounded tutoring">
            Every reply is labelled with where it comes from, so you can tell your materials from general knowledge.
          </Feature>
          <Feature icon={ListChecksIcon} title="Practice and mock exams">
            Questions written from your materials, marked with feedback, and mock exams when you are ready.
          </Feature>
          <Feature icon={TrendingUpIcon} title="A study plan and a map">
            Your topics in the order to learn them, which ones are learned or secure, and a map of how they build on
            each other.
          </Feature>
          <Feature icon={CalendarDaysIcon} title="A plan around your exams">
            Set your exams and the hours you have, and get a plan with reminders as each date comes closer.
          </Feature>
          <Feature icon={BotIcon} title="The Rawi agent">
            It looks at your goals, deadlines and progress, and works out the next thing to study.
          </Feature>
          <Feature icon={LanguagesIcon} title="Explanations in Arabic">
            Study in English and ask in Arabic. The tutor explains in Arabic and keeps the English terms, and a glossary
            collects the terms of each course.
          </Feature>
        </div>
      </section>

      <section className="bg-surface border-y">
        <div className="mx-auto flex w-full max-w-5xl flex-col gap-4 px-4 py-14 md:flex-row md:items-start md:gap-10">
          <ShieldCheckIcon className="text-primary-text size-8 shrink-0" aria-hidden />
          <div className="flex max-w-prose flex-col gap-2">
            <h2 className="font-serif text-xl font-medium tracking-tight">Your materials stay yours</h2>
            <p className="text-muted-foreground text-md">
              Rawi never sells your data or shows it to advertisers, and never shares it with your instructors or
              classmates. AI requests go only to services that keep no copy. Delete your account and everything goes
              with it.
            </p>
            <Link to="/privacy" className="text-primary-text self-start text-base underline-offset-4 hover:underline">
              Read the privacy notice
            </Link>
          </div>
        </div>
      </section>

      <section className="mx-auto flex w-full max-w-5xl flex-col items-start gap-4 px-4 py-16">
        <h2 className="font-serif text-2xl font-medium tracking-tight">Start with one course</h2>
        <p className="text-muted-foreground max-w-prose text-md">
          Sign in with Google or your email. A new account starts empty, and your first course takes a few minutes to
          set up.
        </p>
        <Link to="/sign-in" className={buttonVariants({ size: 'lg' })}>
          Get started
        </Link>
      </section>
    </PublicFrame>
  );
}

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <li className="flex flex-col gap-2">
      <span className="bg-primary-subtle text-primary-text border-primary-subtle-border flex size-7 items-center justify-center rounded-full border text-sm font-semibold">
        {n}
      </span>
      <h3 className="text-md font-semibold">{title}</h3>
      <p className="text-muted-foreground text-base">{children}</p>
    </li>
  );
}

function Feature({ icon: Icon, title, children }: { icon: typeof FileTextIcon; title: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <Icon className="text-primary-text size-5" aria-hidden />
      <h3 className="text-md mt-1 font-semibold">{title}</h3>
      <p className="text-muted-foreground text-base">{children}</p>
    </div>
  );
}

/** A tutor exchange drawn in the app's own style. The course and material are made up. */
function ExampleReply() {
  return (
    <figure className="bg-card shadow-raised flex flex-col gap-4 rounded-lg border p-5" aria-label="An example">
      <figcaption className="text-muted-foreground flex items-center justify-between text-xs">
        <span>Tutor · The Atlantic World</span>
        <span className="bg-muted rounded px-1.5 py-0.5">Example</span>
      </figcaption>
      <p className="bg-muted self-end rounded-lg px-3 py-2 text-base">
        Why did colonists turn to enslaved labour after the epidemics?
      </p>
      <div className="flex flex-col gap-2">
        <p className="text-base">
          Your Week 4 reading links the two directly. The epidemics cut the Indigenous population that colonists had
          forced to work, and they looked across the Atlantic to replace that labour.{' '}
          <span className="text-primary-text font-medium">[1]</span>
        </p>
        <p className="text-muted-foreground text-base">
          Want to check yourself? Name one crop that made the demand for labour grow.
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2 border-t pt-3 text-xs">
        <span className="bg-success-subtle text-success-text rounded px-1.5 py-0.5 font-medium">
          From your materials
        </span>
        <span className="text-muted-foreground">[1] Week 4 reading, The Exchange and its Aftermath</span>
      </div>
    </figure>
  );
}
