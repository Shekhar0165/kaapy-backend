<p align="center">
  <a href="http://nestjs.com/" target="blank"><img src="https://nestjs.com/img/logo-small.svg" width="120" alt="Nest Logo" /></a>
</p>

[circleci-image]: https://img.shields.io/circleci/build/github/nestjs/nest/master?token=abc123def456
[circleci-url]: https://circleci.com/gh/nestjs/nest

  <p align="center">A progressive <a href="http://nodejs.org" target="_blank">Node.js</a> framework for building efficient and scalable server-side applications.</p>
    <p align="center">
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/v/@nestjs/core.svg" alt="NPM Version" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/l/@nestjs/core.svg" alt="Package License" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/dm/@nestjs/common.svg" alt="NPM Downloads" /></a>
<a href="https://circleci.com/gh/nestjs/nest" target="_blank"><img src="https://img.shields.io/circleci/build/github/nestjs/nest/master" alt="CircleCI" /></a>
<a href="https://discord.gg/G7Qnnhy" target="_blank"><img src="https://img.shields.io/badge/discord-online-brightgreen.svg" alt="Discord"/></a>
<a href="https://opencollective.com/nest#backer" target="_blank"><img src="https://opencollective.com/nest/backers/badge.svg" alt="Backers on Open Collective" /></a>
<a href="https://opencollective.com/nest#sponsor" target="_blank"><img src="https://opencollective.com/nest/sponsors/badge.svg" alt="Sponsors on Open Collective" /></a>
  <a href="https://paypal.me/kamilmysliwiec" target="_blank"><img src="https://img.shields.io/badge/Donate-PayPal-ff3f59.svg" alt="Donate us"/></a>
    <a href="https://opencollective.com/nest#sponsor"  target="_blank"><img src="https://img.shields.io/badge/Support%20us-Open%20Collective-41B883.svg" alt="Support us"></a>
  <a href="https://twitter.com/nestframework" target="_blank"><img src="https://img.shields.io/twitter/follow/nestframework.svg?style=social&label=Follow" alt="Follow us on Twitter"></a>
</p>
  <!--[![Backers on Open Collective](https://opencollective.com/nest/backers/badge.svg)](https://opencollective.com/nest#backer)
  [![Sponsors on Open Collective](https://opencollective.com/nest/sponsors/badge.svg)](https://opencollective.com/nest#sponsor)-->

## Description

[Nest](https://github.com/nestjs/nest) framework TypeScript starter repository.

## Project setup

```bash
$ npm install
```

Copy `.env.example` to `.env` and set `MONGO_URI` and `REDIS_URL` to your cloud
connection strings. Set `CORS_ORIGIN` to a comma-separated list of allowed frontend
origins. The `.env` file is ignored by git and is injected into Docker by Compose.

### Shop customers

Shops **cannot add customers**: there is no `POST /customers` route, and the
app has no Add customer screen. A shop sees, renames, deletes and adds entries
for the customers it already has (`GET`, `PATCH`, `DELETE /customers/:id`).
Existing customers, entries and balances in the database are kept.

**Khata requests: the only way a new khata starts.** The customer asks, and
the shop accepts or declines:
1. **The customer asks.** There are two ways:
   - *QR code.* Each shop has its own QR code (`GET /shops/me/qr`, which returns `kaapy://shop/<code>`). The code is made the first time it is asked for and never changes. The owner shows it from Settings, and the customer scans it in the app (`POST /customer/khata-requests/qr`).
   - *Shop page.* The customer asks from the shop's page in the app (`POST /customer/shops/:id/khata-request`).
2. **The server checks the request.** The customer needs a verified mobile number first (400 `phone_required`). A customer can send at most **3 requests a day** (India time) across all shops (429 `request_limit`). Each shop has at most one open request per customer: asking again returns the open request (`already_requested`), and asking where a khata already exists returns it (`khata_exists`). Neither of these uses up one of the day's 3.
3. **The shop answers.** The shop's inbox is `GET /khata-requests?status=pending`, which includes `pendingCount`.
   - *Accept:* `POST /khata-requests/:id/accept {name?}`. The name defaults to the customer's own name, and is required when they have none (`name_required`). Accepting opens the khata under the verified number, or brings back that number's deleted khata, then sends the customer a push (`kind: khata_opened`).
   - *Decline:* `POST /khata-requests/:id/decline`. The customer may ask again.

A shop sees the customer's name and number only, never their email. The shop
page (`GET /customer/shops/:id`) includes the customer's latest `request` and
their `requestsLeftToday`. Requests are stored in `khata_requests`.

### Customer app

Customers have their own accounts, separate from shop accounts: one email can
have a shop account and a customer account. They sign up with Continue with
Google, or with email and password (a 6-digit code emailed to them confirms the
email before the account exists, and forgot password works the same way as for
shops). After that, they add their **mobile number**
in the app and confirm it with an SMS code (Firebase phone auth). Every shop
khata saved under that verified number then shows up, and they get a push
notification (FCM) when a shop adds an entry. Until a number is verified, they
see no khatas.

The routes are:
- `/customer-auth/*`: sign-in. `google`, `register`, `resend-verification`, `verify-email`, `login`, `forgot-password`, `reset-password`, `refresh-token` and `logout`.
- `/customer/*`: profile, `me/phone` (add, change or remove the number), `me/location` (save or remove a shared location), khatas, updates and devices.

**Customer location (optional).** After sign-in, the app offers once to share
the customer's location; they can skip it, and add, update or remove it later
in Account. It is one GPS fix taken when they tap the button (never tracked in
the background). `PUT /customer/me/location` saves the coordinates and the
area/city/state/pincode looked up with the same geocoding provider as shop
addresses (`GEOCODING_PROVIDER`; when that is off or fails, the coordinates are
still saved with an empty area). The street line is not stored. At most 5 saves
a minute. It is only stored for now: no shop sees it.

**Shops list (customer app).** `GET /customer/shops?search=&page=` lists every
confirmed Kaapy shop: nearest first from the customer's saved location
(`$geoNear` on a 2dsphere index on `addressDetails.location`), shops without a
map point after those, and A to Z when the customer has no saved location.
`search` matches part of the shop name, any case. Each row has the distance and
the customer's khata balance at that shop, if any. `GET /customer/shops/:id` is
the shop page (name, address, distance, khata, khata request). Only a shop's name and address
are shown, never the owner's name, email or phone.

**Kaapy credit (udhaar limit).** Credit is off until the customer turns it on
in the app (`POST /customer/credit/turn-on`), agreeing to the interest terms
below. Until then, shops can record payments for them but not udhaar (422
`credit_off`). Every customer account starts with ₹100 of
credit (`creditLimit`, 10,000 paise, stored per account so it can change later).
It is one limit across all shops: what the customer owes everywhere (the sum of
positive khata balances; an advance at one shop doesn't count for another) may
not go above it. Paying back frees it up again.
- A "You gave" entry that would take the customer over the limit is refused with
  422 `credit_limit` (`available`, `limit`), and nothing is saved. An entry that
  only uses up an advance at that shop is always fine, and so is every payment.
- The check runs inside the entry's MongoDB transaction and bumps the account's
  `creditVersion`, so two shops saving at the same moment can't pass the limit
  together.
- Khatas of people with no customer account have no limit.
- The customer sees `credit {limit, used, available}` on `GET /customer/khatas`.
  The shop sees only `credit {status, limit, available}` on `GET /customers/:id`
  (null without an account), never what is owed at other shops.

**Interest, 1st to 1st (India time).** On the 1st of every month, each khata of
a customer who turned credit on before that day gets one `interest` entry: 2%
of what they owed at 00:00 IST, for the whole month. Udhaar taken on the 20th is
free until the next 1st, and paying back on the 2nd refunds nothing. The entry
records the split, `shopShare` (1%, the shop's) and `kaapyShare` (1%, Kaapy's).
The server checks hourly and runs once per month (`credit_interest_runs`), so a
server that was down on the 1st catches up. At most one interest entry per
khata per month (`clientRequestId` `interest:<YYYY-MM>:<khataId>`). The customer
gets a push. Shops can't send `interest` or `kaapy_paid` entries themselves.

**Cash-out.** A shop can cash out any khata of a Kaapy-credit customer that owes
it money (`GET` / `POST /customers/:id/cash-out`). It needs a payout UPI ID
first (`PUT /shops/me/payout`, else 400 `payout_upi_required`).
- The khata gets a `kaapy_paid` entry that settles it to zero.
- A `CashOut` record says Kaapy owes the shop that amount, less the 1% Kaapy
  interest shares the shop still holds (`feesDeducted`). Payment is due within
  24 hours (`payBy`).
- The customer now owes Kaapy instead (a `KaapyDebt`), and their credit is
  `blocked` at every shop (422 `credit_blocked`) until all their debts are paid.
- A debt gets 2% on each 1st, all of it Kaapy's.
- The shop sees its cash-outs on `GET /cash-outs`; the customer sees their debts
  on `GET /customer/credit`.

**No money moves automatically yet.** Kaapy staff send payouts and collect
repayments by hand, then record them with the admin routes. These need the
`x-admin-key` header to match `ADMIN_API_KEY`, which must be at least 32
characters; without it set, the routes return 404.
- `GET /admin/cash-outs?status=pending`, then `POST /admin/cash-outs/:id/paid {reference}`.
- `GET /admin/kaapy-debts?status=open`, then `POST /admin/kaapy-debts/:id/repayments {amount, reference}`.
  Paid in full, the customer's credit is unblocked.
- `POST /admin/interest/run` runs this month's interest now, if it hasn't run yet.

Lending money and charging interest is regulated in India (RBI digital lending
rules; it usually needs an NBFC licence or an NBFC partner). Get legal advice
before real customers are charged.

Customer tokens never work on shop routes, and shop tokens never work on
customer routes.

**Shop and customer accounts are separate.** The same person can have a shop
account and a customer account with the same email or mobile number. Within
each kind, an email or number belongs to one account:
- Shops: one shop per email.
- Customers: one customer account per email, and a mobile number can be confirmed on only one customer account. If another customer account already has the number, it is refused (409 `phone_in_use`).

How an entry reaches the customer:
1. **Kaapy app.** It goes to the customer's in-app list and as a push to their phones.
2. **Email.** Used when the customer has no app account with that verified number, or no push got through, and the shop saved an email.

Google sign-in uses the same `GOOGLE_WEB_CLIENT_ID` as the shop sign-in. Email
codes use Resend (`RESEND_API_KEY`).

Set `FIREBASE_SERVICE_ACCOUNT` (or `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`
and `FIREBASE_PRIVATE_KEY`) to turn on phone verification and push. Without
them, customers can still sign in, but adding a number returns 503
`phone_verification_unavailable`, so no khatas appear. The full console steps
are in `kaapyapp/FIREBASE_SETUP.md`.

**Test mode, for now:** set `CUSTOMER_PHONE_TEST_OTP=123456`. In an app without
Firebase, adding a number then sends no SMS, and the code `123456` confirms it
(`/customer/me/phone/test-code` and `/test-confirm`). This lets anyone claim any
number, and so see that number's khatas. The server logs a warning while it is
set. Remove it before real customers use the app.

### Online payments, Kaapy wallet and withdrawals

Customers pay any amount online (Razorpay). A paid payment is split once, automatically:
open Kaapy debts first (paying them off unblocks credit), then shop dues oldest first
(each khata gets a `paid_online` entry and the money goes into the shop's Kaapy balance),
and the rest goes into the customer's **Kaapy wallet**. The wallet pays the next "You gave"
at any shop on its own (a `wallet_paid` entry); the credit limit itself never changes, so a
customer can spend limit + wallet.

- `GET /customer/payments/summary`, `POST /customer/payments/order`, `POST /customer/payments/verify`, `GET /customer/payments`
- `POST /razorpay/webhook`: Razorpay events `payment.captured`, `order.paid`, `payment.failed` (signed with `RAZORPAY_WEBHOOK_SECRET`). Applying a payment is idempotent, so verify and webhook can both arrive.

Shops withdraw their Kaapy balance to a bank account; Kaapy staff send it by hand within
24 hours and mark it paid (with the bank reference) or failed (the money goes back).
Kaapy's 1% interest share the shop owes is kept from withdrawals, as from cash-outs.

- `GET /banks/ifsc/:ifsc`, `GET|PUT /shops/me/bank` (bank and branch come from the IFSC; the account number is stored AES-256-GCM encrypted with `BANK_DETAILS_KEY`, apps only see the last 4 digits)
- `GET|POST /shops/me/withdrawals`
- Admin: `GET /admin/withdrawals?status=`, `POST /admin/withdrawals/:id/paid {reference}`, `POST /admin/withdrawals/:id/failed {reason}`, `GET /admin/payments`

Settings: `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` (unset: online
payments are off) and `BANK_DETAILS_KEY` (32+ characters; changing it makes saved bank
details unreadable).

### Kaapy score

A CIBIL-like score per customer account: 0 to 100, new accounts start at 75. On the 1st of
each month, once that month's interest is charged, each customer gets a **statement** (all
shops + Kaapy, interest included). On the next 1st it is reviewed against what they paid
that month (shop "got" entries, online and wallet payments, Kaapy debt repayments):

- paid in full: **+3** (max 100); owed nothing: no change
- paid at least half: half the late penalty
- otherwise late: **-10 / -15 / -20** for the 1st / 2nd / 3rd+ late month in a row

While late the customer is overdue; once they pay the overdue amount, the points that run cost
come back minus **2 per late month** (the late mark). Bands: 85+ excellent, 70+ good,
50+ fair, below 50 poor. Information only: it doesn't change limits, and shops never see it.

Runs on its own (hourly check, after the month's interest; overdue customers are re-checked
hourly and whenever the score is viewed). Every step is idempotent.

- `GET /customer/score`
- Admin: score, band and overdue on `GET /admin/customers` (`band=`, `sort=score_asc|score_desc`), full history and statements on `GET /admin/customers/:id`, `scores` on `GET /admin/overview`, `POST /admin/scores/run`

### Admin panel API

Kaapy staff routes, all under `/admin` and behind the `x-admin-key` header (`ADMIN_API_KEY`, at least 32
characters; when it is unset these routes return 404). They are meant to be called only by the admin panel's
own server (`../kaapy-admin`), never from a browser, so the key stays in a server-side `.env`.
The key is redacted from request logs.

- `GET /admin/overview`: counts, money (owed, advances, gave/got, interest, pending cash-outs, Kaapy debt), credit, last 30 days, top shops, recent entries
- `GET /admin/shops`, `GET /admin/shops/:id`, `POST /admin/shops/:id/suspend` `{reason}`, `POST /admin/shops/:id/unsuspend`
- `GET /admin/customers`, `GET /admin/customers/:id`, `PATCH /admin/customers/:id/credit-limit` `{limit}` (paise),
  `POST /admin/customers/:id/suspend` `{reason}`, `POST /admin/customers/:id/unsuspend`
- `GET /admin/transactions` (type, shop, IST date range, search, paging, gave/got totals)
- `GET /admin/cash-outs`, `POST /admin/cash-outs/:id/paid`, `GET /admin/kaapy-debts`,
  `POST /admin/kaapy-debts/:id/repayments`, `POST /admin/interest/run`

Suspending an account logs it out on every device (tokens issued before then stop working), refuses login and
token refresh with `403 account_suspended`, and for a customer blocks Kaapy credit at every shop.

## Compile and run the project

```bash
# development
$ npm run start

# watch mode
$ npm run start:dev

# production mode
$ npm run start:prod
```

## Docker

```bash
docker compose up --build
```

MongoDB and Redis are external cloud services; Docker runs only the API.

HTTP request logs are written to stdout. Follow them in Docker with:

```bash
docker compose logs -f api
```

Logs use `nestjs-pino` and `pino-http` and include the request method, URL,
status code, response time, and request ID. Set `LOG_LEVEL` to `debug`, `info`,
`warn`, or `error` in `.env` as needed.

## Run tests

```bash
# unit tests
$ npm run test

# e2e tests
$ npm run test:e2e

# test coverage
$ npm run test:cov
```

## Deployment

When you're ready to deploy your NestJS application to production, there are some key steps you can take to ensure it runs as efficiently as possible. Check out the [deployment documentation](https://docs.nestjs.com/deployment) for more information.

If you are looking for a cloud-based platform to deploy your NestJS application, check out [Mau](https://mau.nestjs.com), our official platform for deploying NestJS applications on AWS. Mau makes deployment straightforward and fast, requiring just a few simple steps:

```bash
$ npm install -g @nestjs/mau
$ mau deploy
```

With Mau, you can deploy your application in just a few clicks, allowing you to focus on building features rather than managing infrastructure.

## Observability

In production applications, observability is essential for understanding how your system behaves, detecting issues early, and maintaining reliable performance.

[NestJS Observe](https://observe.nestjs.com) automatically instruments your NestJS application, giving you deep visibility into your system with minimal setup:

- **Distributed tracing:** Follow requests across services and understand how they flow through your system.
- **Waterfall analysis:** Visualize request execution and identify slow operations, bottlenecks, and unexpected delays.
- **Performance analysis:** Analyze application performance in real time and quickly pinpoint areas that need optimization.
- **Metrics:** Track key application and infrastructure metrics to understand system health and performance trends.
- **Logging:** Centralize and correlate logs with traces and other telemetry to make debugging easier.
- **Error tracking:** Detect errors quickly and investigate their root causes with the surrounding context.
- **SLA monitoring:** Track service-level objectives and identify when your application is approaching or exceeding defined thresholds.
- **Alarms and alerts:** Set up alerts for critical errors, performance degradation, SLA violations, and other anomalies so your team can react quickly.

## Resources

Check out a few resources that may come in handy when working with NestJS:

- Visit the [NestJS Documentation](https://docs.nestjs.com) to learn more about the framework.
- For questions and support, please visit our [Discord channel](https://discord.gg/G7Qnnhy).
- To dive deeper and get more hands-on experience, check out our official video [courses](https://courses.nestjs.com/).
- Deploy your application to AWS with the help of [NestJS Mau](https://mau.nestjs.com) in just a few clicks.
- Auto-instrument your application with [NestJS Observer](https://observer.nestjs.com). Distributed tracing, metrics, and logging made easy. Error tracking and performance monitoring for your NestJS applications.
- Visualize your application graph and interact with the NestJS application in real-time using [NestJS Devtools](https://devtools.nestjs.com).
- Need help with your project (part-time to full-time)? Check out our official [enterprise support](https://enterprise.nestjs.com).
- To stay in the loop and get updates, follow us on [X](https://x.com/nestframework) and [LinkedIn](https://linkedin.com/company/nestjs).
- Looking for a job, or have a job to offer? Check out our official [Jobs board](https://jobs.nestjs.com).

## Support

Nest is an MIT-licensed open source project. It can grow thanks to the sponsors and support by the amazing backers. If you'd like to join them, please [read more here](https://docs.nestjs.com/support).

## Stay in touch

- Author - [Kamil Myśliwiec](https://twitter.com/kammysliwiec)
- Website - [https://nestjs.com](https://nestjs.com/)
- Twitter - [@nestframework](https://twitter.com/nestframework)

## License

Nest is [MIT licensed](https://github.com/nestjs/nest/blob/master/LICENSE).
