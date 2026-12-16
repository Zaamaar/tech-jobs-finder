# tech-jobs-finder

A terminal tool for a remote job search in IT support, cloud support and junior DevOps.
It finds hiring managers and recruiters (via [Monid](https://monid.ai)), drafts a **personalized, honest** email for each,
lets you **review every one**, then sends them **slowly** from your own Gmail.

```
find  →  draft  →  review  →  send  →  status / mark / follow-ups
```

Nothing is sent without your explicit `send --yes`. Everything else is reversible.

## Safety rules built in
- **Dry run by default.** `send` only previews unless you add `--yes`.
- **No send caps.** Every approved email is sent; only a random 90 to 240 s pause between emails is kept. (Gmail itself limits regular accounts to roughly 500 emails a day.)
- Optional: `REQUIRE_VERIFIED=true` skips guessed addresses scoring below `MIN_EMAIL_SCORE` (off by default).
- No send-hours restriction: send whenever you like.
- **First emails are plain text: no links, no attachments.** They end with "Happy to send my CV if that would be useful." The CV link appears only in a follow-up (one link max) or when you reply to someone who asks.
- **Draft checks:** every email must state it is remote, include an opt-out line, and may not mention a tool, cert or link that is not in `profile.json`. Failing LLM drafts fall back to a template.
- Do-not-contact list (`mark <email> dnc`). Bounces are added automatically.
- Stops on any SMTP error instead of retrying.
- Monid: capped lookups per run, prints your wallet balance before and after, stops on `402`.

## Setup (one time)

```bash
git clone https://github.com/Zaamaar/tech-jobs-finder && cd tech-jobs-finder
npm install            # needs Node 22+
npm run outreach -- init
```

### 1. Your facts: `profile.json`
Already filled from your CV. Add `"cv": "https://..."` under `links` (e.g. a page on your portfolio). It is used only in follow-ups; send the CV yourself when someone replies and asks. Never add a skill or cert you do not have: the drafter and checker only trust this file.

### 2. Monid key (contacts)
1. Sign up at <https://app.monid.ai> and create a key at <https://app.monid.ai/access/api-keys> (shown once).
2. Put it in `.env` as `MONID_API_KEY=monid_live_...`. Do not add a card or wallet top-up; stay on the free tier.
3. **Endpoints are pre-pinned** in `monid.config.example.json` (outbound.dev: people search about $0.001 per person; email lookup $0.02 only when an email is found). `init` copies them. To use others, discover them yourself:
   ```bash
   npm run outreach -- probe linkedin people search
   npm run outreach -- probe inspect <provider> <endpoint>     # shows input fields + price
   npm run outreach -- probe find work email
   ```
   Then edit `provider`, `endpoint` and `input` in `monid.config.json`. The "Free People API" paths shown on Monid's landing page were not available to API keys in testing. Expect to pay a few cents; the free $1 credit covers roughly 50 emails.
4. If email lookups report a 429 rate limit, wait; the tool stops and does not charge for it.

### 3. Free AI key (drafting)
1. Go to <https://aistudio.google.com/apikey> and create a key with your Google account.
2. `.env`: `LLM_PROVIDER=gemini` and `GEMINI_API_KEY=...`. (No key? Use `LLM_PROVIDER=none` or `draft --template`.)
3. Free-tier limits and model names change; if you see a model error, update `GEMINI_MODEL`.

### 4. Gmail app password (sending)
1. Turn on 2-Step Verification: <https://myaccount.google.com/security>.
2. Create an app password at <https://myaccount.google.com/apppasswords> (name it "tech-jobs-finder").
3. `.env`: `GMAIL_USER=you@gmail.com` and `GMAIL_APP_PASSWORD=` the 16-character code.
4. `.env` is git-ignored. Never paste these keys into chat or commit them.

Check everything: `npm run outreach -- doctor`

## Finding contacts
`find` spreads searches across regions (South Africa, UAE, UK, Netherlands, Germany, Ireland, Canada, US, Australia, Singapore) and segments, keeps only people at tech/IT companies, **saves everyone it finds even without an email**, then looks up emails for the first few. Email providers are tried in order (outbound.dev, then Hunter); a rate-limited provider is skipped. Hunter returns *guessed* addresses with a confidence score; the tool only sends to addresses that are verified or score at least `MIN_EMAIL_SCORE` (default 85).
`enrich` looks up emails for saved leads that still have none, without searching again. Both print your Monid balance before and after. Typical cost: about $0.01 per 10 people and $0.02 to $0.025 per email found.

## Daily routine (about 10 minutes)
```bash
npm run outreach -- find --segment all            # contacts (free-tier capped)
npm run outreach -- draft                         # personalized drafts
npm run outreach -- review                        # approve / edit / reject each one
npm run outreach -- send                          # dry run: see what would go out
npm run outreach -- send --yes                    # really send (slowly; leave the terminal open)
npm run outreach -- status
```
Replies: `mark person@company.com replied`. Opt-outs: `mark person@company.com dnc`.
After 7 days: `draft --followups`, review, `send --yes` (one follow-up per person, never more).

## Other inputs
`npm run outreach -- import contacts.csv` (columns: name, title, company, email, linkedin, location). CSV emails count as "found", so set `REQUIRE_VERIFIED=false` only if you verified them yourself.

## Tests
`npm test` (16 tests cover validation, warm-up limits, the send window, dedupe, and the send guards with a mocked mailer).

## Responsible use
Send one-to-one, honest, relevant emails, and respect opt-outs. Monid's terms prohibit spam and make you responsible for privacy and marketing-law compliance. Do not email people with no plausible link to hiring for these roles.

## Free mailbox check

Off by default (`GUESS_EMAILS=true` to enable). Tested from a home connection: 0 of 23 company servers answered (blocklisted IP, timeouts, connection limits), so it only makes sense from a server with a clean IP. When on, `enrich` and `find` first try to guess each person's address (`first.last@`, `flast@`, ...) and ask the company's mail server whether the mailbox exists, without sending anything. Only addresses the server confirms (and that are not catch-all domains) are kept, marked `verified`. Paid lookups run afterwards for the rest.

- Needs outbound port 25: test with `nc -vz -w 5 gmail-smtp-in.l.google.com 25`. Works from many home networks, not from most clouds.
- Try one address: `npm run outreach -- check someone@company.com`
- Skip it with `GUESS_EMAILS=false`.
- Limits: catch-all and unreachable servers return no answer and are skipped. A small share of "valid" results can still bounce.

## Free route when money runs out

Paid lookups are off by default (`--budget <dollars>` turns them on up to a limit). Hunter's free API credits (about 50 a month) are used first.

1. `npm run outreach -- export` writes saved leads with no email to `data/leads-need-email.csv`.
2. Upload that CSV to the free web apps (Apollo, Prospeo, Snov.io, Skrapp, Hunter) and export results with an `email` column.
3. `npm run outreach -- import results.csv` fills the emails into the matching leads (by LinkedIn URL or name + company).
