# Rawi

One account-based learning app. Visitors see a landing page, the terms and the
privacy notice. Signing in with Google or with a code sent by email opens a
personal workspace backed by Neon and private R2 files. New accounts start
empty. A connection is required.

Requires Node.js 22.12+ and npm.

```sh
npm install
npm run dev
```

Development starts Vite at http://localhost:5173 and the Hono Worker API at
127.0.0.1:8788. `npm run dev:backend` is an alias for the same app. Use the
designated backend in the ignored `.dev.vars`. Missing configuration produces
an unavailable screen. Startup and sign-in never seed a workspace.

## Stack and development

React and Vite, Cloudflare Workers Static Assets and Hono, Neon PostgreSQL
through `pg` (with a Hyperdrive binding in production), Drizzle, Cloudflare
Queues for background jobs, Better Auth with Google and emailed-code sign-in,
private R2 files, Workers rate limiting and Workers logs.
Keep credentials server-side.
In development an email sign-in code is printed to the worker log as
`dev-sign-in-code`, and nothing is sent.
The public development origin is `http://localhost:5173`, with Google callback
`http://localhost:5173/api/auth/callback/google`. Existing bindings are described
in `.dev.vars.example`. Text-only work does not require original-file storage.
The R2 binding is remote in development, so `wrangler` must be logged in. The
first upload after a long idle can fail once while the binding reconnects, and
Retry then succeeds.

```sh
npm run format
npm run typecheck
npm run build
npx wrangler deploy --dry-run
```

`npm run preview` serves the production build and proxies `/api` to the Worker.
Schema changes use `npm run db:generate` and `npm run db:migrate` against the
designated development database. Startup never migrates. The schema was reset
for the restructure, and `drizzle/0000_baseline.sql` is the baseline that
later migrations follow. Applied migrations remain unchanged.

## Deploying

`wrangler.jsonc` defines `staging` and `production`. Each has its own R2 bucket,
queue, rate limits and email binding, and runs with Smart Placement.

Production is served at `https://rawi.mukeremshifa.com`, a temporary domain set
under `routes` in `wrangler.jsonc`. The deploy creates its DNS record and
certificate. Before the first deploy of an environment:

- Sign in with `npx wrangler login` to the Cloudflare account that holds the
  domain, and check it with `npx wrangler whoami`. Everything below goes in that
  account.
- If the development bucket is in another account, `npm run dev` stops starting,
  because its R2 binding is remote. Give development its own login:
  `npx wrangler auth create rawi-dev`, then `npx wrangler auth activate rawi-dev`
  in this folder. The commands below then need `--profile default`.
- Use Workers Paid. The free plan allows 10 ms of CPU for each request or queue
  message. Measured locally, a page takes 13 to 20 ms and reading a 3 kB document
  about 100 ms. The free plan also sends sign-in codes only to addresses verified
  in the account.
- Create its Neon database. Run `npm run db:migrate` with that database's
  `DATABASE_URL` set in the shell, which wins over the one in `.dev.vars`.
- Create its Hyperdrive config from the direct connection string, the one without
  `-pooler`, and add the binding to that environment:
  `npx wrangler hyperdrive create rawi-<name> --connection-string "<url>" --caching-disabled`.
  Caching must stay off. It is on by default, keeps reads for 60 seconds and is
  not cleared by a write, so a student could see old data after saving.
- Create its queue with `npx wrangler queues create rawi-jobs-<name>`, and its
  bucket with `npx wrangler r2 bucket create rawi-materials-<name>`. Copy
  `src/server/r2-cors.json`, put the app's origin in it, and apply the copy with
  `npx wrangler r2 bucket cors set rawi-materials-<name> --file <copy>`.
- Put the marker file in the bucket. Uploads are refused without it, since it
  proves that the binding and the `R2_*` values name the same bucket. It is one
  line of text, `<R2_ACCOUNT_ID>/<R2_BUCKET_NAME>/<R2_ENVIRONMENT>`, uploaded with
  `npx wrangler r2 object put rawi-materials-<name>/_rawi/environment --file <file> --remote`.
- Onboard the sending domain to Cloudflare Email Sending and set `EMAIL_FROM`
  as a var on that environment.
- Create a Google OAuth client with the callback `<origin>/api/auth/callback/google`.
- Set the secrets with `npx wrangler secret put NAME --env <name>`:
  `DATABASE_URL`, `BETTER_AUTH_SECRET` (new, never the development one),
  `BETTER_AUTH_URL` (the app's origin, with no slash at the end),
  `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, the `R2_*` values with
  `R2_ENVIRONMENT` set to the environment's name, `DATALAB_API_KEY` (from an
  account with credit, or PDF, Word and PowerPoint files cannot be read) and
  `OPENROUTER_API_KEY` (a key with a credit limit).
- Fill in the contact address in `src/client/features/public/Legal.tsx`, have
  the terms and privacy notice reviewed, and set `reviewed` to true.

Then `npm run build` and `npx wrangler deploy --env <name>`.

To move production to another domain, change `routes`, `BETTER_AUTH_URL`, the
Google callback and the origin in the bucket's CORS rule, and `EMAIL_FROM` if the
sending domain changes too. Accounts and data stay, and everyone signs in again.

Requests are limited per minute and per Cloudflare location: sign-in by
address, codes by email, the API and paid work (AI, conversion, embedding) by
account. The limits are in `wrangler.jsonc`, and the paid routes in
`src/server/limits.ts`.

## Layout

- `src/client`: the React app. `app/` holds the shell (sidebar, header,
  command menu, reminders), routing and sign-in, `features/` holds one folder
  per area of the product, `components/` holds the layout, states and the
  `ui/` kit, and `lib/` holds the API client, account context and data layer.
  Server state goes through TanStack Query: `lib/query.ts` has the client and
  path-shaped keys, `lib/data.ts` has `useApi`, `useApiPages`, `useApiAll`
  and `useSave`. Design tokens live in `styles/globals.css`. In development,
  `/dev/kit` shows every kit component in both themes. Feature pages load on
  first use, and so does KaTeX, which sets formulas in materials, questions and
  tutor replies.
- `src/server`: the Hono Worker. `worker.ts` is the entry point, `app.ts`
  applies middleware and mounts `routes/`, which call `services/`. The
  database client, schema and migration runner live in `db/`.
  `api-types.ts` is the only server file the client may import, types only.
- `src/shared`: code used by both sides. `contracts/` holds request schemas
  and response shapes, `domain/` holds pure learning logic.
- `dev`: the development seed, its fictional fixtures and `measure.ts`.
- `drizzle`: generated migrations.

## Accounts and saving

Protected links preserve their path, query and fragment through Google sign-in.
New learners choose a display name and study defaults, then enter their empty
workspace. Account settings separate the Better Auth profile from study and
appearance preferences. Google manages the sign-in email.

Private screen state and unsaved edits stay in memory. Saved means acknowledged
by the server. Failed saves retain the current input and retry details while the
page stays open. Leaving, reloading or signing out warns about unsaved work.
Sign-out must reach the server and invalidates other open tabs. Connectivity
failures do not establish sign-out or open a cached account.

Before first use, a learner reads what Rawi keeps and where it goes
(`features/account/Pilot.tsx`), confirms they are 18 or older and agrees to the
pilot. The server records the terms version and time on the preferences row,
and a new `CONSENT_VERSION` asks everyone again. The same note stays in
Settings, Your data. Keep it true of the code when storage, AI routes or deletion
change.

Delete account, in Settings, Your data, takes a typed DELETE and removes the
account and everything in it (`services/account.ts`). Links between rows that
guard single deletes elsewhere are cleared first in one transaction, the user
row cascades to every workspace table, and after the commit the workspace's
files are removed from storage by prefix. Files that fail to delete are logged
under the workspace id.

There is no offline workspace, device-storage screen or JSON import/export flow.
Original uploaded files remain available through authorized material downloads.

## How it fits together

Everything starts from material. A version is read into sections and facts,
sections are linked to topics, and practice and the tutor work on a scope.
Model calls are few and checked, and code does whatever it can.

## Materials

An upload goes to private R2, then through a conversion adapter into blocks
that Rawi owns (`src/shared/contracts/document.ts`): headings, paragraphs,
lists, tables, equations, figures, code and quotes, with typed inline spans
and source pages. Nothing is editable after conversion, and the original
stays downloadable. Pasted text, `.md` and `.txt` use the Markdown adapter
at publish time. PDF, DOCX and PPTX are converted by Datalab in the
background. Put `DATALAB_API_KEY` in `.dev.vars`. Without it those uploads
keep their original and show a conversion failure that can be retried once
the key is set.

Up to 10 files go into a client queue, at most 3 transferring at once. The
queue is memory only, so a closed tab loses unsent files. Questions, tutor
replies and topics cite `{ materialId, versionId, blockIds }`, and the Reader
opens `/materials/:m/versions/:v#block-:id`.

## Reading and topics

Every readable version gets an ingest job (`services/knowledge/`) in stages:
structure, embed, digest, figures and repair. Structure splits the version
into sections keyed by heading path, each with a content hash, and takes
facts code can see. Digest writes a summary, key terms and typed facts with a
confidence for each section. A replaced version digests only the sections
whose hash changed and copies the rest, and embeds only passages whose heading
and text changed. Prerequisites between sections are
worked out in code from defined terms and references to earlier parts.

A syllabus, one per course, is read into 8 to 20 topics and its assessments.
After each version is read, `assign_topics` links its sections to the topics
they cover or mention, and proposes new topics when substantial sections teach
something no topic names. That is how a course without a syllabus gets its
outline and how a midway upload adds topics. New topics are linked by title.
Work out topics again on the course page links every section once more. In a
course without a syllabus, when one topic takes most of a batch while there is
room for more, often a broad topic the student protected, the model reads
those sections once more without it, so the subjects inside can become topics.
Corrections apply in place with Undo, and a re-read never renames or removes
a topic the student changed or has work on.

Jobs are queue messages (`services/jobs.ts`), queued by the request that
starts the work and by the course status read, and run under a lease. Work
that is not finished, such as a long reading or a conversion still processing,
queues itself again a few seconds later. The hourly cron sweeps up anything a
message missed. Without a queue binding, work starts after the response. One pass runs topic jobs, then reading, then the topic
links reading queued.

## Scopes

A scope (`services/scopes.ts`) is a topic, a set of sections, an assessment,
the whole course or one material. Topic and assessment scopes resolve to
their sections when used, so a new upload joins them without a rebuild.

## Questions

There is one bank per workspace (`services/questions/`), keyed by material,
section and content hash rather than by scope, so any scope draws on it and a
replaced version keeps the items of its unchanged sections.

- Code builds cloze, flashcards, matching, ordering and multiple choice on
  definitions and numbers from facts, at no cost.
- A model writes multiple choice for other facts, numeric templates and
  self-checks. A numeric template is checked once, then code fills in fresh
  values and computes the answer each time. A second reader solves every
  written item from its source before the key is compared, and judges
  multiple choice wrong answers that can be ruled out without the material.
- A practice run starts at once from the bank and what code can build. What
  only a model can write joins the run as it passes its checks, and the run
  says how many could not be written. The kinds ticked share the run equally.
- Exam rehearsals draw from the same bank and show no feedback before the
  whole paper is submitted.
- Every format is marked by code, except flashcards and self-checks, which the
  student marks against the answer.

## Learner model

Mastery is read per section from marked answers (`shared/domain/mastery.ts`)
and is never stored. Each local day with a right, unaided answer moves the
section's next review out (1, 3, 7, 16, then 35 days), and a day with a wrong
answer brings it back to tomorrow. Hinted or partly right answers hold it, and
self-marked answers do not count. A section reads as not checked, shaky,
learning or secure. A topic is due when a section it introduces or covers is
due, and that drives review suggestions, the planner and review reminders. The
tutor sees each level in the scope, what is due and the prerequisites the
student has not shown, and asks most about shaky sections. Topic readiness
shows a topic's mastery from its sections, tutor questions included, beside
its exam evidence, which counts only unaided exam work as independent. The two
are kept apart on purpose. The planner and the home suggestions decide what
is weak from mastery, so unaided practice counts there, and a close assessment
still asks for a timed rehearsal.

## Study plan

The course page is a study plan (`features/study/`): the outline's topics in
order, grouped by week or unit, with the first topic not yet learned open. A
topic reads as learned once its mastery is learning or secure. A topic's page
shows its theory, which is the sections that introduce or cover it with their
summaries and key terms (`services/study.ts`), then a short quiz on the topic
that returns to the page. Once a hint is used, the question offers the tutor,
since the answer already counts as helped. The knowledge map puts each topic to
the right of the topics it builds on. My learning shows the streak, which counts
days with an answered question or a tutor session with some learning in it.

## Tutor

`POST /tutor/:id/ask` saves the question and streams the reply in one
request. Retrieval searches the course with text first and vectors when text
leaves the question's terms uncovered, then judges the evidence sufficient,
partial or absent. Absent is answered without a model call. An answer from
outside the session's scope is labelled so. Stop ends a reply within a second
and keeps what arrived. A reply whose Worker went away is settled the next
time the session is read.

Check my understanding, or Ask me a question, poses a question from the bank
on the session's scope, or on the section the session started from, weighted
toward sections the student missed lately. No model is called. The student
answers and checks it in the conversation, and code marks it as a tutored
result in the session's own run, which practice does not list. The next turns
see the question and its result. While it is unanswered, every reply is held
back until it is known not to give the answer away. Talk me through it
searches for the question and its answer. A model writes a check only when
the bank has nothing for the session.

Every open session offers one next step, chosen by code from the learner model
and the turns so far (`services/guide.ts`): a review question when part of the
scope is due, talking through a wrong answer, explaining the weakest section
and then checking that section, and wrapping up after five questions. It reads
each step from the action saved with the turn, not from its wording. The
student can ask anything instead. Study with the tutor, on the home page's next
suggestion, starts a guided session whose first message says what it will work
on and why. An ended session shows its next review date.

Each course keeps short tutor notes (`courses.tutor_notes`). When a session
with some learning in it ends, one background call rewrites them from the
session's turns and marked answers: what the student understands, what they
keep getting wrong, what help worked and what to come back to. Every tutor
turn reads them, and a question the materials do not cover can still be
answered from them. The course's tutor page shows the notes in full, and
Forget clears them.

## Study agent

Rawi works toward each student's goals on its own (`services/agent/`). A goal
is a course and usually an assessment, set by the student or made from a dated
assessment in the syllabus. The agent runs on the hourly cron sweep, after a practice
run or tutor session ends, and when the student chooses Check now on the
agent page, one run per workspace at a time under a lease.

Each run observes the learner model, goals, the week's plan and missed
sessions, then code decides what to do (`shared/domain/agent.ts`): set or close
a goal, plan the week through the planner, write questions ahead of the next
session, send a reminder, or add a line to the tutor notes. A decision carries
a key, so nothing is repeated. Tools wrap the services that already hold the
rules, so the agent never marks an answer or writes evidence, and its model
work goes through the engine within the workspace caps. Every action is
recorded with what was seen, the reason, the outcome and its cost, and the
"What Rawi did and why" page shows them. A model writes only the short note at
the top of a run, and a note with a number the actions do not contain is
refused in favour of the code's own.

## Studying in a second language

A student can set a first language (Arabic for now) under Study defaults. Rawi
then keeps two things apart: understanding the concept, and handling it in
the language of the course. Checks and exams stay in English.

- The course glossary (`services/language/glossary.ts`) lists every term the
  materials define, with the material's own definition and a gloss and one
  sentence in the first language, written once per definition and kept.
- In practice, a question that uses glossary terms offers them. Opening them
  before checking is language support: `item_results.language_support` records
  it apart from a hint, and like a hint it holds the mastery ladder, so a
  supported right answer never counts as independent.
- The tutor explains in the first language on request, quoting the material in
  English. A question written in Arabic is rewritten as an English search query
  on a route that keeps no copy, then answered in Arabic. Search by meaning
  alone finds the right section for most Arabic questions, but the evidence
  verdict counts the question's own words, so the rewrite stays. Asking in Arabic while
  a bank question waits records language support on it. A reply in another
  language than its passages keeps citations to real passages and is labelled
  as a translation, since it cannot be checked word for word.
- The agent reads these signals. After a right answer with language support it
  schedules a check on that section without support three days later, and when
  support keeps coming up it prepares the glossary and tells the tutor notes.
  The agent page counts answers that were right alone, with a hint, or with
  language support.

## AI engine

One engine in `src/server/ai/` serves every task. A task declares what it
needs: a skill (chat, extract, write, check, vision or embed), its data class,
lane, output cap, cache policy and attempts. `catalog.ts` lists routes with
prices and the preferred order for each skill. Features never name a model.

Every model call goes through OpenRouter (`adapters/openrouter.ts`). A route in
`catalog.ts` names an OpenRouter model and the providers it may run on, and
every request asks for endpoints that keep no prompts. What a student writes
goes further: only to routes marked `student`, whose providers keep nothing at
all, which today means Claude on Amazon Bedrock and the free route below. Google models on Vertex are
left out, since Google may keep prompts its safety filters flag. Claude Haiku
5.5 serves the tutor, digests and the solving check, GPT-6 Luna writes
questions so a different model family checks them, Claude Sonnet 5.5 is the
last paid resort, and Titan Text Embeddings v2 (1024 dimensions) embeds both
material and student questions. In OpenRouter's privacy settings, enforce zero
data retention and exclude safety retention.

When every paid route refuses, as when the account has no credit, text work
falls back to GLM 5.3 on Decart, a free model whose endpoint keeps nothing.
OpenRouter's own free router (`openrouter/free`) is not used, since most
free endpoints may keep prompts. The fallback has limits. Free requests are capped
for the whole account, at 20 a minute and 50 a day, or 1,000 a day once the account
has bought 10 credits in all. A negative balance blocks free models too. There is no
free route for images or embeddings, so figures stay undescribed and search uses
text alone, and one model then both writes and checks questions. Its provider is
often busy, so a busy answer is asked again up to four times, five seconds apart,
and a reply can take half a minute to start.

Funding sources are rows in `funding_sources`. The `platform` row uses
`OPENROUTER_API_KEY` and allows $0.50 a day and $5 a month per workspace. A
student can add their own OpenRouter key in Settings. Keys are sealed with a
key derived from `BETTER_AUTH_SECRET`, so rotating that secret retires them.

Every provider call is a row in `ai_calls`, reserved from list prices before
sending and settled from the cost OpenRouter reports. An uncertain outcome stays charged and is never
retried automatically.

A task may give the model tools (`ai/tools.ts`). The model then calls tools
from the task's allowlist over several steps until it replies, within the
task's step cap and token budget, and on the last step it may only reply. Each
step is its own `ai_calls` row with its `step` number. A tool's input is
checked with zod before it runs, and a failed check or a refusal goes back to
the model as the tool's result. In a streamed reply, a step that may still
call tools holds its text until it passes 500 characters, since models
announce a call in a sentence first. No feature gives the model tools yet.

## Development seed and measurement

Fictional fixtures live in `dev/fixtures`. Seed an existing development
account, which must have signed in once:

```sh
npm run db:seed -- --email you@example.com
```

PowerShell users should use `npm.cmd run db:seed -- --email ...` if the npm
shim consumes the separator. The seed (`rawi-dev-v3`) adds three courses:
the Atlantic World and Statistical Inference with readings and no syllabus,
and Minds, Machines and Meaning with only a syllabus. Topics, facts and
questions are not seeded. Rawi reads the materials when a course page opens.
`dev/fixtures/midway-*.md` are for trying a midway upload, and
`dev/fixtures/originals` holds small originals for the Datalab path.

```sh
npx tsx dev/measure.ts --email you@example.com --suites retrieval,questions,tutor
```

`measure.ts` measures retrieval, question yield and cost, and tutor latency
and cost on the seeded courses. `--read` first runs all reading work. It
removes the tutor sessions it creates. A full run costs a few cents.
`--chat ROUTE` serves tutor replies from one catalog route for that run, and
`--dump FILE` writes each reply to a file, so routes can be compared on the
same cases and read side by side.

```sh
npx tsx dev/tools.ts --email you@example.com
```

`tools.ts` runs a two-tool loop on the chat route and prints each step from
`ai_calls` with its cost.

## Remaining work

- Owner decisions: prices and plan numbers.
- Each database round trip from the development machine takes 100 to 130
  ms, and opening a connection takes several, so a request spends close to a
  second on the database in development. Production should use Hyperdrive and
  Smart Placement, which keep both short. Independent reads are batched into
  one statement with `reads` (`src/server/db/reads.ts`), so a page costs one to
  three round trips. A tutor reply prepares its turn in about 1.3 seconds, and its first word
  arrives about 2.3 seconds after the question is saved in development. Saving
  the question is the next place to look.
- R2 holds objects from before the database reset that no row points to.
- The seed gives the winds material a figure with a written description, so
  figure retrieval is measured. Describing a real image with the vision route
  still needs an uploaded document with figures to check.
- Later: voice, chart specs, shared question pools, organisation policy,
  illustrations and a topic map.
