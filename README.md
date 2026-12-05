# E-Shop Backend API

A comprehensive REST API for an e-commerce platform built with Node.js, Express, and MongoDB. Features include JWT authentication, payment gateway integrations (Stripe & Telebirr), order management, and email notifications.

## Stripe and Telebirr: sandbox setup

Use an isolated backend and test database, not production orders or pending
payments. Existing local credentials are not automatically replaced or enabled.

1. In the backend environment set `STRIPE_MODE=test`, and use Stripe sandbox
   `sk_test_*` credentials for `STRIPE_KEY_E_SHOPUSA` (or its existing USA alias).
   Alternatively, `STRIPE_SECRET_KEY_TEST` and `STRIPE_PUBLISHABLE_KEY_TEST`
   provide the USA sandbox keys without replacing the corresponding live keys;
   they are considered only when `STRIPE_MODE=test`.
   No live key is used as a fallback in test mode. Omitted `STRIPE_MODE` retains
   live-only behavior; invalid modes and mismatched keys block payment.
2. Set the matching USA publishable key on the backend. Website and native
   card forms load the current key from authenticated `GET /stripe/config`;
   hosted wallet deposits use the backend's selected secret key. Reload the
   card form after changing mode. Never put secret keys in clients.
   Ethiopia products/services charged in USD require the dedicated
   `STRIPE_SECRET_KEY_ETHIOPIA_USD` and `STRIPE_PUBLISHABLE_KEY_ETHIOPIA_USD`,
   or the corresponding `_TEST` variables for test mode. Both keys must match
   `STRIPE_MODE` and the same merchant; configure a current Admin FX quote.
3. Configure Telebirr with the **sandbox credentials and exact API/checkout
   URLs supplied by Telebirr**: `TELEBIRR_BASE_URL`, `TELEBIRR_WEB_BASE_URL`,
   `TELEBIRR_APP_ID`, `TELEBIRR_FABRIC_APP_ID`, `TELEBIRR_MERCHANT_APP_ID`,
   `TELEBIRR_MERCHANT_CODE`, and `TELEBIRR_PRIVATE_KEY`. Register a public HTTPS
   `NOTIFY_URL` ending in `/api/v1/telebirr/webhook`, an approved
   `WEB_REDIRECT_URL`, and `MOBILE_REDIRECT_URL=addugeneteshop://payment-success`.
   Set `USE_MOCK_TELEBIRR=false`, `USE_MOCK_SIGNING=false`, and
   `TELEBIRR_ALLOW_INSECURE_TLS=false`. These verified flows query the actual
   configured gateway, including its sandbox; mock success is never accepted.
   `STRIPE_MODE` does not select Telebirr's environment.
4. Configure HTTPS `WALLET_PAYMENT_RETURN_URL` to an existing website Income or
   profile page. Enable the regional and individual deposit requirement only
   for test driver/store accounts that need wallet deposits.
5. Point both clients at this backend (`VITE_API_BASE_URL` and mobile
   `EXPO_PUBLIC_API_URL`, including `/api/v1/`), restart the backend and rebuild
   clients. Mobile card entry needs a native development/production build,
   not Expo Go. Enable card/Telebirr independently in each region's Admin
   payment-method settings.

USA cards and wallet deposits charge USD. Ethiopia domestic product checkout
(including grouped/multi-delivery), completed/Admin-reviewed ETB rides and ETB
driver/store deposits support Telebirr. USA-to-Ethiopia ETB export payments
remain supported. Telebirr never charges USD; Ethiopia rides and wallets stay
ETB, without automatic USD conversion. Ethiopia USD card support remains
limited to eligible quoted product/service checkouts.

Test a successful payment, decline, interrupted return, repeated status checks,
disabled method and wallet credit exactly once. Use Stripe sandbox test cards
only (see https://docs.stripe.com/testing/overview) and Telebirr's approved test
accounts. Redirects alone do not prove payment. Never create another charge
to resolve uncertainty. Telebirr ride IDs are saved before gateway initiation;
ambiguous or failed/closed ride attempts require status recovery/support, not
another ride or an unverified manual payment confirmation.

For production, deploy separately with `STRIPE_MODE=live`, matching live
merchant/public keys and approved Telebirr production settings. Do not switch
merchant, database or environment while payments/refunds are outstanding.
Local automated tests do not establish merchant approval or gateway readiness.

## Prepaid cash/off-platform fee deposits

The **Income dashboard** on website/mobile has a separate deposit wallet for
drivers and stores (independent or company-owned). Regional and account
requirements default **OFF**; Admin must explicitly enable both.
`GET/PUT /api/v1/finance/wallet-config` controls the regional master switch.
`PUT /finance/accounts/:kind/:accountId/wallet/settings` accepts
`{ enabled, lowBalance, minimumBalance }`; warning must exceed the minimum.
OFF preserves balances/history and pending payment recovery, while pausing
new top-ups, cash-fee deductions and deposit-related new-work restrictions.
Other Admin suspensions, approval and availability requirements remain.

Wallet currency is ETB in Ethiopia and USD in USA, with no conversion.
`POST .../wallet/deposits` accepts `{ amount, currency, method, requestKey }`.
Bank/company-receipt claims additionally require `reference` and the actual
`depositedAt` ISO date/time. Claims never self-credit: Admin must confirm actual
receipt through `POST .../wallet/deposits/:id/verify` with
`{ action: "approve", confirmedReceived: true }` (or `action: "reject"`).
Amount, deposited time, submission time, verification time and balance after
credit appear in history. Completed bank/receipt references must be unique
within the region/currency; include the bank name in non-globally-unique references.

USD card deposits use Stripe hosted Checkout with regional credentials matching
`STRIPE_MODE`. Configure `WALLET_PAYMENT_RETURN_URL` to an HTTPS website
account/profile URL. ETB deposits use the configured Telebirr H5 gateway;
mock signing/payments and insecure TLS are not accepted. Existing regional
bank/card/Telebirr availability switches apply to new deposits/payments.
The Income response includes `wallet.cardUnavailableReason` when a card
deposit is unavailable, including the missing USA payment switch, Stripe
credentials or HTTPS return URL. It is null when card deposits are available.
`POST .../wallet/deposits/:id/start` resumes a saved gateway attempt;
`POST .../wallet/deposits/:id/verify` performs authenticated server-side queries.
Redirects/client claims never credit funds. The existing finance scheduler also
reconciles saved gateway attempts every minute, including after switches are OFF.
An ambiguous Telebirr start must be queried/reconciled, never submitted as a
second payment. Rollout requires live gateway testing and verified company bank
instructions; automatic gateway availability fails closed without credentials.

Completed, confirmed **cash** product/delivery/ride fees are debited atomically
and once, using the existing fee snapshot (not the entire company-owned income).
Online-paid transactions keep existing earnings accounting and never debit
deposits. Historical completed finance rows are reconciled before enabling;
switches do not retroactively charge them. Cash fees reversed by a source
refund/cancellation credit the saved fee back once. Cash earnings are excluded
from payouts, so the same fee is not also deducted from a payout.
Offline transactions not recorded in this platform cannot be detected
automatically: Admin records itemized additional fees through
`POST .../wallet/charges` with `{ amount, notes, requestKey }`.
No recurring subscriptions or automatic currency conversion are added.

At/below the configured minimum, only **new** assignments/orders are blocked;
active work can finish. Verified top-ups restore eligibility above the minimum
without clearing manual Admin suspensions. Low-balance/credit alerts are saved
transactionally to the website/mobile inbox; registered mobile devices receive
queued pushes. Deposit balances and unresolved claims block account deletion.
Legacy driver balances/history are retained; pending legacy deposits can still
be verified once, but new submissions/adjustments use the Income wallet.
Deploy the new schemas/indexes, including the receipt uniqueness index, before
enabling either requirement. MongoDB transactions require the existing replica
set deployment.

## Regional ride and service availability

The shared USA storefront switch is managed at `/api/v1/settings/usa-availability`
using public GET or admin PUT with `{ "enabled": true|false }`. It defaults
ON and is stored in the `E_ShopUSA` database. OFF blocks USA catalog browsing and
new shopping for everyone except regional Admin and approved verified testers;
existing authenticated orders, payments and delivery operations remain available.
The setting also applies to the legacy USA database alias; tester membership is
checked in the selected database. Ethiopia remains unaffected. Mobile and website
must deploy the matching clients to show the restricted storefront experience.

Uncached `GET /api/v1/settings/service-availability` returns
`{ rides: boolean, services: boolean, financialHealth: boolean, testingAccess: boolean }`.
Current admins can `PUT` partial ride/service switches, or `{financialHealth: boolean}`
separately. Financial Health uses the existing `financial-health` setting, retaining
its OFF default; the other switches default ON. Settings are persisted independently
in the database selected by `x-database-name` (`E_Shopping` for Ethiopia,
`E_ShopUSA` for USA).

Admin-only `GET/PUT /settings/testing-access` manages `{emails: string[]}` for the
selected database. One normalized, deduplicated email list is shared by disabled
services and maintenance. Bypass requires a signed-in, currently existing account
with a verified matching email, or current database Admin status. The list is never
included in public responses; personalized availability is private and uncached.
Removal takes effect on the next server request; both clients refresh within 30 seconds.
Tester access never grants Admin privileges or access to another user's financial data.

For ordinary users, OFF rejects ride quotes/comparisons and conversion of unrequested quotes to
bookings, or new `POST /service-requests`, with 403. Settings read failures block
new activity with 503. Existing requested rides can still dispatch, complete,
cancel and settle; request history, updates and payments remain accessible.
Re-enabling restores new requests without modifying saved fares or records.
Deploy this backend before the matching mobile/website controls.

Maintenance also enforces access on backend business routes. Authentication,
status/settings endpoints and saved-payment recovery remain reachable; existing
gateway callbacks and background reconciliation continue. Site maintenance flags
remain independent of individual service switches. A tester cannot enable a disabled
ride tariff: normal fare configuration and all other permissions still apply.

Checks: `node --test tests/testing-access.test.js tests/service-availability.test.js tests/rides.test.js tests/financial-management.test.js`.

## Customer pickup or delivery

Website and mobile product checkout quotes allow an independent choice for every
actual supplying store, after matching inventory to destination allocations.
Existing quotes/orders default to delivery. Before payment, send
`POST /api/v1/stores/checkouts/:id/fulfillment` with
`{ "selections": [{ "storeId": "<supplying-store-id>", "method": "pickup" }] }`,
including **every** supplying store exactly once (`pickup` or `delivery`).
Only the quote owner can change unexpired product quotes. Totals and vehicle
options are recalculated server-side; quote expiry is unchanged. Domestic
collection has zero delivery/speed charges and displays the supplying store's
saved collection address. Delivery stores retain their separately priced routes.
Prepare sends vehicle selections only for actual domestic delivery orders.

Pickup orders stay pinned to their collection store, have no driver dispatch
or five-minute response expiry, and retain reserved stock until physical handover
is cross-checked. Customer and assigned store owner/Admin separately send
`POST /api/v1/stores/checkouts/:id/orders/:orderId/pickup-confirmation` with
`{ "party": "customer", "note": "<handover reference>" }` or party `operator`.
Notes are required (1-300 characters); repeats are idempotent. Noncash payment
must be verified first. Both confirmations consume domestic stock, complete the
order and settle cash payment. Normal individual edits cannot bypass this flow.
Cancellation/refund uses existing checkout endpoints before either confirmation.

USA-to-Ethiopia pickup means **collection in Ethiopia**, not the US store.
Admin's USA international shipping settings now optionally accept a geocoded
`ethiopiaPickup` address (same fields as `hub`, with country Ethiopia) and
`finalDeliveryUsd` (nonnegative, two decimals, defaults to zero). No configured
collection address means international pickup is unavailable. The existing
tariff remains international shipping; USA store-to-hub and international
shipping charges apply for both fulfillment choices. The separate final-delivery
fee is charged once per recipient shipment if any supplying store is delivery,
and split only among its delivery orders. Quotes and payments snapshot these
fees/addresses. Duties/customs are excluded from checkout and charged later by
the destination hub (see "Inbound international hub").

Address validation accepts an omitted optional `address2` (apartment/unit), as
well as an omitted Ethiopia postal code, as empty strings. Collection street,
city, country, label and contact phone remain required. Clients use the saved
destination collection/dispatch coordinates for final-delivery map previews;
the preview does not change the tariff or use customer GPS. Configuration
changes require a new unprepared quote; prepared payment snapshots stay fixed.

International confirmation waits for arrival in Ethiopia and verified payment.
US `Delivered` still means arrival at the US hub. All-pickup shipments finish
after both confirmations for every active pickup order; mixed shipments also
require Admin's final-delivery proof. Store assignments and customer/Admin
checkout history expose collection addresses and independent confirmation state.

Checks: `node --test tests\multi-delivery.test.js tests\international-shipping.test.js tests\store-dispatch.test.js`.

## Store product publishing and nearest-store pricing

Store owners manage their linked locations under `/api/v1/stores/me/locations`.
`GET /{storeId}/inventory` returns populated full product documents, including
`createdByStore`, category, brand, descriptions, and image gallery fields.
After inventory migration, owners can:

- `POST /{storeId}/products` to atomically create an approved shared-catalog
  product and its store inventory; `PUT /{storeId}/products/{productId}` edits
  only products created by that store and atomically updates its `price`,
  `countInStock`, and `minStock`. Responses are the product document at top
  level with `notificationWarnings: string[]`.
- `DELETE /{storeId}/products/{productId}` to remove only their own unreserved
  product with no order history. It never removes another store's inventory.
- `POST`, `PUT`, and `DELETE /{storeId}/categories[/{categoryId}]` to create
  or edit owned shared categories. Creation reuses an existing category whose
  name matches after case/spacing normalization; categories referenced by
  products cannot be deleted. Responses are top-level category documents with
  `createdByStore` provenance and `notificationWarnings`.
- Existing inventory and store-profile mutations also notify admins and the
  linked owner. Failed notification delivery is returned in a warning array
  without rolling back a saved mutation.

`GET /api/v1/products/catalog-settings` reports
`{ nearestStorePricingEnabled: boolean }` (false by default). Admins can update
it with `PUT` and the same boolean field; enabling it requires completed store
inventory migration. The flag does not rewrite catalog prices. With the flag
on, clients hide home/search catalog prices and request
`GET /api/v1/products/{productId}/nearest-store?latitude={lat}&longitude={lng}`
for detail pricing. Coordinates must be supplied and valid; the response
includes the nearest approved/open store with unreserved stock, its own
inventory price and `storefrontId`. No eligible stock returns 404, never a
catalog-price fallback. Checkout and `/stores/checkout-availability` require
that resolved storefront context and customer coordinates while this mode is
enabled; inventory reservation rechecks the selected store's current price and
stock.

Product image signing at `/api/v1/cloudinary/sign` (and legacy `/sign`) now
requires an authenticated admin or approved linked store owner. Store owners
may sign only `eshop/products` uploads. The signed upload still happens
directly from the client to Cloudinary; send its `secure_url` in product
`image`/`images`.

## Ownership accounting and manual settlements

The website and mobile app share `/api/v1/finance` (JWT and selected-database
header required):

- `GET /admin/report`: separate ETB/USD rolling-period reports with owned income,
  independent platform fees/net income, service income and unallocated income.
- `GET /admin/accounts`: stores and drivers; only safe account summary fields.
  Account summaries include `payoutEligibility` (account-level `eligible` and
  `reason`) separately from the admin's `payoutsEnabled` setting.
- `GET /accounts/:kind/:accountId`: income, collected balances, fee settings,
  transactions, payouts, and store products/inventory. `kind` is `store` or
  `driver`; `me` resolves the signed-in account. Other IDs require ownership or
  admin access. Store responses include the owner's locations for switching.
- Admin `PUT /accounts/:kind/:accountId/settings`: `isCompanyOwned`,
  `payoutsEnabled`, `financeFees` (category to `{ type: "percent"|"fixed", value }`).
  Store categories: `products`; driver categories: `delivery`, `rides`.
- Admin `PUT /accounts/:kind/:accountId/access`: `action` is `approve`, `deny`,
  `recover`, `suspend`, or `reinstate`. Denial and suspension require a nonempty
  `reason` (maximum 2000 characters); rejection reasons are visible only to admins.
  The legacy store/driver denial and driver suspension endpoints also require
  reasons, so deploy the backend and updated admin clients together. The account
  directory access endpoint does not send the legacy driver approval email or push;
  admins can use the separate notification action. Store suspension blocks new checkout assignments and payout requests
  without cancelling existing orders or payments. Checkout with an assigned store
  requires replica-set transactions, including when inventory management is disabled.
  Reactivation does not change approval, payout settings, or deposit restrictions.
- Admin `GET /accounts/:kind/:accountId/audit`: up to 200 most recent recorded
  changes, including administrator, reason, and before/after ownership, approval,
  suspension and payout access. History begins when this feature is deployed;
  older changes cannot be reconstructed. Account changes and their audit records
  are committed together using MongoDB transactions (replica set required).
- `POST /accounts/:kind/:accountId/payouts`: `amount`, `currency`, `requestKey`.
  Owners create early requests; admin creates manual requests. Use a unique
  request key and reuse it for transport retries.
  New requests and weekly queues require an approved, independent, non-suspended
  account with payout access enabled. Balance and payment review remain separate.
  Existing payouts and idempotent retries are not cancelled by eligibility changes.
- Admin `GET /admin/payouts`, `POST /admin/payouts/batch-weekly`, and
  `PUT /admin/payouts/:payoutId`. Payment confirmation requires `status: "paid"`,
  a real `reference` and `confirmedTransferred: true`; rejection uses
  `status: "rejected"`. Finalized records cannot be reopened.
- Admin `PUT /accounts/store/:accountId/inventory/:productId`: `price`,
  `countInStock`, `minStock`; stock cannot go below reservations. Inventory
  updates and shared catalog product edits notify affected linked store owners.
- Admin `GET /accounts/:kind/:accountId/profile`: safe business profile, linked
  account-holder contact fields and owner locations; no sign-in credentials.
- Admin `GET /admin/catalog`: approved catalog options for store listings.
- Admin `POST /accounts/store/:accountId/products`: `name`, `description`,
  `brand`, `category`, HTTPS `image`/optional `images`, `price`, `countInStock`,
  `minStock`; creates an approved product linked to this store and, after
  inventory migration, its initial inventory in one transaction.
- Admin `POST /accounts/store/:accountId/inventory/:productId`: adds an approved
  existing catalog product with `price`, `countInStock`, `minStock`. Duplicate
  listings return 409 rather than changing stock or reservations.
- Admin `POST /accounts/:kind/:accountId/notifications`: `title` (1-120 chars),
  `body` (1-2000 chars). Recipient is resolved server-side from the selected
  account, not the request body. Messages persist without push tokens. Product
  additions notify the linked owner; saved-write notification failures are
  returned separately, while failed standalone notifications return an error.

Admin business inspection uses shared GET handlers at
`/stores/admin/:accountId/dashboard`, `/stores/admin/:accountId/assignments`,
`/products/admin/stores/:accountId/fulfillment-products`,
`/drivers/admin/:accountId/{dashboard,queue,available-deliveries,completed-today,wallet}`
and `/rides/admin/drivers/:accountId/dashboard`. These require an authenticated
admin, validate explicit account IDs, work for independent and owned accounts,
and keep the caller's identity. Store inspection is per location, not a merged
owner total. Existing `/me` behavior is preserved. No scoped admin POST/PUT
delivery, fulfillment or ride impersonation endpoints are introduced.

Completed orders, rides (including reviewed terminated fares), and services post
immutable ownership/fee allocations to `FinanceEntry`. Services belong entirely
to AdduGenet. Fees are capped at gross; owned net income is zero. Defaults retain
5% for independent products, the existing independent delivery rate (15% when
unset), and zero for rides until configured. Fee and ownership updates affect
future completed transactions. Source payment/refund changes update collection
eligibility without rewriting allocations. Source deletion retains the ledger.
Source mutations carry a durable synchronization key, cleared conditionally
after ledger synchronization. Failed posting is retried on financial reads and
weekly scans. Historical import runs once per database; subsequent reads scan
only pending source updates.
Unassigned income is not treated as company-owned and requires accounting review.
Ledger amounts use integer minor units and original transaction currencies,
not the checkout's optional converted payment currency.

MongoDB transactions/replica-set support is required. Participant version writes
serialize payout reservations, confirmations and ledger adjustments to prevent
double withdrawal. Paid/pending payouts reduce availability; incomplete payments,
cash already received directly, refunds and unassigned income cannot fund payouts.
Cash platform fees remain part of the existing wallet/manual reconciliation
workflow; digital delivery fees are deducted from earnings, not also from prepaid
wallets. No wallet top-up is treated as earned income.

There is **no automatic transfer provider**. All new payouts start pending.
Weekly scans queue available balances once per account/currency/UTC Monday week;
the first scan after a restart recovers the current week. The admin may also
trigger the queue. No scan marks funds paid. Early requests use the same collected
balance safeguards and require manual admin payment. Payout access defaults off.
Above-balance requests are saved as `review_required` without reserving funds.
Admin can reject them or confirm payment only after sufficient collected funds
become available; manual review never permits an overdraw. Cash transaction totals
are displayed for manual reconciliation and cannot fund these payout requests.
Legacy store payout routes use the same reservation/confirmation safeguards.

Before enabling payouts, review the first historical import: completed records
are imported using saved subtotals/item amounts and current ownership/fee settings
because old records did not snapshot those policies. Missing historical item
prices require correction/review rather than inventing a payable balance. Keep
the unique FinanceEntry and Payout request-key indexes enabled. Deploy this
backend together with the shared website/mobile finance screens.

Validate with `node --test tests/finance.test.js tests/order-dashboard.test.js tests/operator-workspace.test.js`.

## Shared website notification inbox

Business events sent through `helpers/push-notify.js` and the existing notification
send/admin endpoints persist `Notification` documents on the recipient User
model's database connection, even when the account has no Expo tokens.
Token-only driver assignment paths also save entries for the driver's linked
user. Existing mobile Expo payloads and push-token registration remain supported.
Admin broadcasts now reach every account's inbox as well as registered devices.

Authenticated endpoints under `/api/v1/notifications`:

- `GET /inbox`: `{ notifications, unreadCount, nextCursor }`; newest first, 20
  entries per page. Each entry has `id`, `title`, `body`, `data`, `isRead` and
  `createdAt`. Pass `?before=<nextCursor>` for older entries. `unreadCount` covers
  the entire inbox, not just the current page.
- `PUT /inbox/:notificationId/read`: idempotently mark an owned entry read.
- `DELETE /inbox/:notificationId`: delete an owned entry and return its ID and read status.
- `PUT /inbox/read-all`: mark the signed-in user's existing unread entries read.

Inbox endpoints use the JWT `userId` and selected database; even admins cannot
read or mark another user's inbox through these endpoints. Responses are not
cacheable. Existing send endpoints retain their push result fields (`sent`,
`tickets`, `receiptIds`); `sent` counts Expo messages, not stored inbox entries,
so successful inbox delivery with no registered mobile devices returns `sent: 0`.
Explicit send endpoint persistence failures are forwarded to the API error
handler. Business-event sends remain best-effort: failures are logged and
returned with an `error` field so a saved order/assignment is not rolled back by
a notification failure. Expo delivery is attempted independently of inbox storage.

Deploy this backend before the website. Collections and indexes use the existing
per-database Mongoose model setup; no backfill or new environment variables are
required. History starts after deployment. The mobile device-local inbox/read
state is unchanged and is not synchronized with the website. Browser push when
the site is closed is not included.

Validate with `node --test tests/notifications.test.js`.

## Per-store delivery routes and store dispatch

New product quotes on website and mobile use `storeRoutes` in USA and Ethiopia.
Each fulfilling store has its own road route: store -> first drop-off -> subsequent
drop-offs. Charge its configured vehicle base fee, distance rate (USA miles /
Ethiopia kilometers), and one speed surcharge per store. Nearby stores do not
share a fee. Select one vehicle for all destinations from that store; other stores
may use different vehicles. Exact-cent destination shares conserve each route's
fee and billable distance for receipts, commissions and refunds.
The geographic nearest-next ordering is priced using actual Google road legs;
it is not a guaranteed shortest-road-route optimizer. Driver travel to pickup,
other customers' detours and operational batching never reprice a reserved fee.
US exports use these rules only for the US store-to-hub legs; international
shipping remains separately priced.

Checkout allocates nearest eligible matching-price stock first, within the
selected storefront family when applicable. After payment/checkout activation,
stores accept or reject timed requests. Rejections/timeouts try other eligible
stores before the configured default-store fallback. The fallback stays in a
durable no-expiry list even while the default store is offline, including for
unrelated storefronts. If no open store has stock, checkout can quote and reserve
matching stock at the approved configured default even while closed. Activation
keeps that stock reserved in the offline queue to prevent overselling. Claiming
transactionally revalidates the reservation; rejection, rerouting and cancellation
release it.
The default store must open to claim; it may instead reroute or reject for Admin
review. Claiming and rerouting never require Admin approval. A claimed request
can be prepared and dispatched directly, or rerouted before it is released to a
driver batch. Rerouting offers other eligible stores a timed chance to accept.
Only explicit fallback rejection enters Admin review; it does not cancel payment
or refund it. Store changes do not change the saved customer delivery fee.

Admins use **Store Requests** on either client, backed by
`GET stores/admin/assignments` and
`POST stores/admin/assignments/:id/{accept|reroute|ready}`. Claiming uses the
assigned/default store (or an explicit `storeId`). Admin can bypass ownership,
online status and storefront scope; approved status, stock and matching prices
still apply. Admin rerouting reopens prior
eligible attempts except the released store, with an offline default queue if
none can accept. Admin can release ready packages using
`POST stores/admin/dispatch-batches` with `{ "orderIds": ["..."] }`.
Rejected requests remain visible for review, including after cancellation.
Deletion uses the existing Admin order-delete endpoint: grouped deliveries must
first be cancelled through their checkout and any required refund reconciled.
Claim/reroute cannot reopen cancelled, payment-pending or driver-dispatched orders.

New orders carry `storeRouteVersion: 1`. Acceptance alone never offers them to
drivers. Owners use `POST stores/me/assignments/:id/ready`, then
`POST stores/me/dispatch-batches` with `{ "orderIds": ["..."] }`.
Select 1-20 accepted ready packages from one open approved owned store with the
same vehicle. Packages from different customer checkouts may share a batch.
A single-package dispatch needs no reason. Unknown measurements permit only a
single manually selected package; measured batches must fit vehicle capacity.
`StoreDispatch` records and transactional order locks prevent duplicate release.
No driver being online is necessary to queue a batch.
Owner and Admin batch endpoints start driver assignment immediately after saving,
without waiting for a partner driver's response before returning the batch ID.
The scheduler retries queued batches if the initial attempt fails.

Drivers claim the entire store batch atomically through the existing
available-deliveries API. Pickup, navigation and delivery gates require all live
packages in that batch to be collected before any drop-off. Other stores in a
customer's checkout prepare/dispatch independently. Payments and refund records
remain in the original `CheckoutGroup`; the dispatch batch is not a new payment.
Driver approval, availability, capacity and partner pickup radius are rechecked
on claim. A driver's combined operational route may include several batches.

Deploy backend first, then website and mobile together. Inventory and vehicle
pricing must already be enabled, with an approved default store and valid map
pins. Existing quotes/orders retain their saved legacy pricing and dispatch,
including cart-wide pickup gates on historical `cartRouteVersion: 1` orders.
No backfill or repricing of paid orders is required.

Older accepted orders do not show preparation controls until explicitly upgraded.
**Enable store preparation** on either client calls
`POST stores/{me|admin}/assignments/:id/enable-preparation` with optional `{ "vehicle": "car" }`.
Only the assigned store owner or Admin can opt in. Legacy cart-wide orders upgrade
all active packages together, only after every store has accepted and before any
driver assignment/pickup. Saved fees, checkout IDs, billing routes, payment records
and stock reservations stay unchanged. Existing company offers are withdrawn.
The upgrade does not mark packages ready: each store then uses **Mark package ready**
and **Dispatch selected**. Missing cargo measurements are recorded as unknown and
require single-package dispatch; orders lacking a saved vehicle require explicit
selection of a suitable enabled vehicle. No automatic migration runs.

Focused tests: `node --test tests\cart-route.test.js tests\cart-dispatch.test.js tests\store-dispatch.test.js tests\store-inventory.test.js tests\multi-delivery.test.js tests\driver-route.test.js`.

### Shared unclaimed delivery assignments

Website and mobile driver dashboards use authenticated
`GET /api/v1/drivers/me/available-deliveries` and
`PUT /api/v1/drivers/me/available-deliveries/:id/claim`. Unassigned, dispatch-ready
carts saved under legacy rules are not restricted to the driver selected for an
automatic company offer. Eligible available company and partner drivers can
claim them; the first successful transactional claim wins. A claim accepts the
whole cart immediately and does not require a live socket or a second acceptance.
Both reads and claims enforce approval, suspension, availability, delivery mode,
vehicle, remaining capacity and ride exclusions. Partner drivers must be within
the existing 5 km first-pickup radius; company drivers retain their no-radius
fallback. New store-dispatch batches instead designate one company driver at a
time: nearby available partner first, nearest available company driver next
(without a radius limit), then nearest eligible offline company driver. Offline
offers persist in `companyOfferDriver` and appear only in the designated company
driver's list. A nearby eligible partner may still manually claim an unclaimed
batch. Approval, service, vehicle, ride and cargo checks govern fallback selection;
going online and meeting current capacity are required for self-claim.
Driver-list recovery also persists a company offer for already queued batches,
even when a nearby partner is marked available but has not accepted. This
socket-independent recovery does not wait on partner availability; nearby eligible
partners retain manual claim access, and the first transactional claim wins.
Prepared and dispatched scheduled store batches also appear as upcoming offers
for their designated compatible company driver, including while offline.
Listing them preserves `dispatchStatus: scheduled` and the saved delivery windows.
`upcoming: true` identifies a future delivery window, not a claim restriction.
Drivers may claim a released store batch immediately, before its scheduled
window; company drivers may also reject/reroute it before pickup. Availability,
approval, cargo capacity and assignment permissions still apply. Legacy orders
retain their due-only claiming rules. `packageDeliveryWindows` exposes each live
package's order ID and saved schedule, and store cards show their delivery window.
Early claiming never changes saved delivery dates or fees.
Measured store batches may use any enabled vehicle that fits the combined load
in the driver's actual configured vehicle, regardless of the billed vehicle.
Unknown-size single packages still require the explicitly selected vehicle;
fit for a different vehicle cannot be established without measurements.
Historical cart-wide assignments retain exact vehicle matching.
Partner responses expose pickup stops and approximate drop zones only,
preserving exact recipient address/phone privacy before pickup.

Unclaimed requests remain in the database when nobody is available. Company
drivers see this durable backlog on reopening, focus and periodic refresh even
while offline or full, with `canClaim: false`; going online does not assign an
order automatically through the list. Company drivers have `canRespond: true`
on their unclaimed ready requests, even without an available alternative.
New store batches require a designated offer to respond. `PUT orders/:id/company-reject` and `/company-reroute` both record
that driver's refusal for the whole cart, clear the company offer and leave the
request queued for other eligible company or partner drivers. These actions
remove it only from the responding driver's list. Reject also flags it for
non-blocking Admin review through `orders/admin/company-rejections`; Reroute
does not. The saved response's `action` distinguishes the two while both use
`status: "rejected"` to exclude the responding driver. Historical rejected
responses without an action remain visible to Admin. Neither action sets
the dispatch-blocking `adminReviewRequired` field, cancels the order, changes
its price or refunds payment. Partner drivers cannot use these company response
actions. Blocking-Admin-review, cancelled,
future-scheduled and not-store-accepted requests cannot be released this way.
An assigned company driver may also release the whole batch before any pickup.
Once any live package is picked up, neither drivers, stores nor Admin may reassign
the batch; a physical handover workflow is not implemented.
Previous refusals exclude only the responding driver from subsequent claims
and offers. Existing automatic dispatch and company offer APIs remain supported.

Dispatching store owners and Admin use
`POST stores/{me|admin}/assignments/:id/drivers/reroute` to release/reoffer the whole
batch without splitting it. Driver rejections remain visible in **Admin > Store
Requests**, including after cancellation, and do not block other drivers.
`POST stores/admin/assignments/:id/drivers/assign` with `{ "driverId": "..." }`
directly assigns the complete batch (or legacy single delivery), bypassing online
status, ownership, proximity and previous refusal. The selected driver must still
be approved, non-suspended, compatible and have capacity, with no active ride or
exclusive load. Admin assignment never turns an offline driver online.
Admin can also claim matching stock and release ready batches from closed approved
stores. None of these overrides bypass payment/refund, stock, preparation,
scheduled-window or pickup/completion safeguards. Use the existing checkout
cancellation/refund flow before deleting active paid orders.

## Regional payment availability

Deploy this backend before the matching website/mobile payment controls.
`GET /api/v1/settings/payment-methods` is public and uncached; authenticated
Admin `PUT` accepts only partial boolean switches, for example
`{"methods":{"cash":false,"card":true}}`. Both requests use
`x-database-name` to select USA or Ethio. Each region persists its own
`SiteSetting` with key `payment-methods`; omitted methods default ON.
Updates to one method do not overwrite the others.

Cash, bank, card and Telebirr switches apply identically in development and
production. USA cash no longer requires `developmentCashOnDelivery`.
New grouped reservations, ride payment-method selection, new card intents,
legacy order submissions and legacy Stripe/Telebirr starts enforce the
regional setting. Disabled methods return 503; if all switches are OFF the
message is "Payment is temporarily unavailable. Please try again later."
Settings database failures also return 503, never an enabled fallback.

Existing grouped reservations and saved ride methods can be recovered;
existing card intents, confirmation/status endpoints, gateway callbacks and
refunds remain accessible. Legacy order creation remains a new submission:
coordinate disabling around already-paid legacy orders, which need their
method re-enabled before submission. Switches do not replace actual provider
configuration or currency support: USA-to-Ethiopia product checkout supports
ETB bank transfer and live Telebirr; Ethiopia USD products support the dedicated
USD Stripe merchant and USD bank transfer. Converted/service payments exclude
cash. Ethiopia domestic ETB products and completed ETB rides also support
Telebirr when configured; Telebirr is never offered for USD.

### Telebirr for USA products paid in ETB

The existing USA Telebirr admin switch controls new reservations and gateway
starts. Configure the existing live Telebirr environment variables, HTTPS
gateway/checkout URLs and a whitelisted `NOTIFY_URL`; mock signing/payments and
insecure TLS are not accepted for this checkout. The exchange-policy response
includes `telebirrAvailable` for both clients. No credentials belong in either
client.

`POST /stores/checkouts/:id/payment` accepts `clientType: "web"` or `"mobile"`
and returns a saved `paymentUrl`. The server persists one merchant order ID
before contacting the gateway and charges only the locked ETB amount.
`POST /stores/checkouts/:id/confirm` queries Telebirr's authenticated
`payment.queryorder` API and verifies the merchant order, currency and amount.
Only verified success activates child orders. Redirects, legacy mock status
responses and client-reported success never activate grouped orders.

Existing payment recovery continues after the admin switch is disabled.
Pending or unknown gateway status prevents cancellation/stock release; the
expiry worker retries reconciliation and releases only gateway-closed/failed
orders. An ambiguous initiation timeout must be checked or escalated to support,
not retried as another charge. Telebirr refunds are manual: return the funds,
then record the actual reference through the existing admin manual-refund route.
Validate real merchant credentials, gateway payment and closure in staging
before production rollout; local tests use mocked gateway responses.

## Optional store logos (shared mobile and website)

Stores use the existing `Store.logo` field; no database migration is needed.
Company-store creation/editing, generic store creation/editing, owner registration,
owner profile updates and branch creation accept an optional `logo` HTTPS URL
(maximum 500 characters). Omit it on edits to retain the saved image; send `""`
to remove it and let clients display initials derived from the registered name.
Invalid URLs, non-string values and non-HTTPS URLs return HTTP 400 before saving.
Directory/storefront and owner-profile responses include the saved logo.

Mobile and website forms can select JPEG, PNG or WebP files up to 5 MB,
uploaded through the existing Cloudinary signing integration into `eshop/stores`.
The resulting secure URL is persisted only when the store form is saved.
Cloudinary must already be configured on the backend; upload failures are shown
to the user and never replaced with a fake saved image. Replacing/removing a
logo changes the store reference, not the shared Cloudinary asset itself.
Deploy this backend before the matching clients so company-store logo edits persist.

## 🚀 Features

- **User Authentication & Authorization**
  - JWT-based authentication
  - Email verification system
  - Password reset functionality
  - Admin role management

- **Product Management**
  - CRUD operations for products
  - Image upload support (single and gallery)
  - Category management
  - Featured products
  - Inventory tracking

- **Order Management**
  - Order creation with email notifications
  - Order status tracking
  - User order history
  - Total sales analytics

- **Payment Integrations**
  - Stripe payment gateway
  - Telebirr mobile money (Ethiopian payment system)
  - Mock mode support for testing

- **API Documentation**
  - Interactive Swagger UI
  - Comprehensive OpenAPI 3.0 specification

### Swagger coverage and validation

Open `/api-docs` for Swagger UI or `/api-docs/swagger.json` for the generated
OpenAPI document. The spec includes the recent provider OAuth and optional 2FA
flows, passenger/driver rides, store inventory, grouped delivery checkout,
international shipping, exchange rates, dashboards and notification aliases.
Authentication requests document token-free 2FA challenges separately from
completed access-token responses, plus database selection, PKCE, email delivery
failures, backup codes and fresh-factor management. Apple callbacks use a form
body, not JSON. Browser redirects require provider credentials and registered
callbacks; Swagger UI cannot substitute for the native app's PKCE/browser flow.

Definitions are maintained in router annotations, `swagger-extra.js` and the
focused `swagger-auth.js`, `swagger-commerce.js`, and `swagger-rides.js` modules,
merged by `swagger.js`. Request/response schemas and permissions describe the
actual handlers; no API behavior is changed by these documentation modules.
The scanner resolves annotations relative to the backend, not the shell's
working directory. Restart/redeploy the backend to publish documentation changes.

Run `node --test tests/swagger.test.js` to validate the OpenAPI document and
references, require response/path-parameter documentation, compare declared
literal endpoints across all mounted routers (including nested routers and
aliases), and guard authentication public/protected distinctions. Keep the
mount list in that test in sync when introducing a new router.

### Scheduled delivery and store order dashboards

#### USA products shipped to Ethiopia, payable in birr

An independent, **off-by-default** product-only flow lives in the USA database.
Customers select the USA catalog and **Pay birr & ship to Ethiopia**. Local USA
USD checkout and Ethiopia's USD checkout are unchanged; rides and quoted
services do not gain birr payments in the USA database. Native product prices,
pickup delivery fees and US accounting stay USD. The authoritative charge is:

`ETB payment = round((USD products + USD store-to-hub fees + USD international shipping) * birrPerUsd, 2)`

`GET/PUT /api/v1/exchange-rate/`, `/apply` and `/refresh` use the independent
`usa-etb-export-checkout` policy when the selected database is USA. Admin controls
its own enablement, manual Apply, provider and automatic-refresh toggle.
As for the Ethiopia policy, a rate is usable strictly **under 24 hours** after a
successful apply. Applying or fetching the same numeric rate records a new
timestamp/revision/history entry; changing settings does not renew it. Failures
never extend expiry. Provider response fields remain **birr per 1 USD** for both
directions; reuse the server provider registry described below or choose a
different provider for each policy. Automation runs in the existing scheduler
for USA as well as Ethiopia. New quotes/prepares require a current rate; prepared
payments retain their rate snapshot even after disablement or expiry.

Configure **Admin > US Shipping** in the USA region:

- The complete **US consolidation-hub address**, verified with Google Geocoding.
  Product pickups are assigned from US inventory near that hub. US drivers
  travel only from stores to the hub, never on an impossible driving route to
  Ethiopia. Ethiopian recipient addresses are also server-verified, and are
  saved separately from domestic hub destinations.
- USD shipping base, per-billable-kg rate and minimum, volumetric divisor
  (cm3/kg), maximum billable kg per recipient and maximum parcel dimension.
  For each recipient, actual weight and packaged volume include every purchased
  unit, across all pickup stores. Billable weight is the larger of total actual
  kg or total volumetric kg, rounded **up to 0.001 kg**. Shipping is
  `max(minimumUsd, baseUsd + billableKg * perKgUsd)`, rounded to USD cents.
  One international fee is charged per recipient, not per pickup. This tariff
  is Admin shipping pricing, not a live carrier quote; final Ethiopian delivery
  is configured separately and omitted for collection.
- Explicit **export approval** per product (`exportToEthiopia`); default false.
  Admin must verify shipment/import legality and carrier coverage and measure
  package weight/dimensions. Unapproved, missing-size, overweight or oversize
  items block checkout. US inventory migration and enabled vehicle pricing
  are prerequisites. Changing rate, tariff, hub, export approval or package
  data invalidates an affected unprepared quote. Prepared orders use snapshots.

Bank accounts must be explicitly tagged **ETB in the USA database**. Only bank
transfer is allowed for this flow: no card, cash, Telebirr or other service
payments. Native USA bank lists still offer only USD accounts.

`POST stores/checkouts/quote` with `paymentCurrency:"etb"` creates an international
product quote, supporting existing per-item quantity/address allocations and
vehicle upgrades for US pickups. The group `international` snapshot includes
hub, tariff revision, per-recipient shipping/weight/status and the customs notice.
Child USD shipping cents and converted ETB cents are apportioned exactly so child
payment/refund totals sum to the parent. `totalPrice` remains USD; `paymentAmount`
is ETB, with `exchangeRate.direction:"usd-to-etb"`. Never relabel USD cost fields
or store sales as birr. International shipping is not store product revenue.

Preparation atomically reserves US stock. Before the 15-minute hold ends, the
customer submits sender/reference via the usual checkout `/confirm` endpoint.
This enters **`bank_review`**, not `placed`: stock stays reserved, including
after the hold/rate expires, but store acceptance/driver dispatch remain blocked.
Admin verifies the exact saved ETB total in the actual bank account with
`POST stores/checkouts/:id/bank-confirm`; only then are stores notified and
acceptance deadlines start. Review receipts promptly: submitted receipts are
**not automatically rejected/released**, to avoid releasing already-paid stock.
Owner cancellation is blocked during review. Admin may use
`POST stores/checkouts/:id/bank-reject` with `{noFundsReceived:true}` only after
verifying that no funds arrived; it retains the receipt and releases inventory.
If funds arrived, confirm payment and use the documented manual bank refund
workflow instead. Never ask a customer to pay again after a submitted receipt.

Admin manages each recipient shipment using
`POST stores/checkouts/:id/shipments/:shipmentId`, with `status`, `note`, and,
when exporting, `carrier` and `trackingNumber`. Stages are strictly sequential:
`awaiting_hub -> at_hub -> shipped -> arrived_ethiopia -> delivered`.
Payment must be verified and all noncancelled pickup orders for that recipient
must have reached the hub. Export requires carrier/tracking details; final
delivery requires a proof/recipient-confirmation note. Updates record an audit
history and propagate to child receipts and customer order tracking. Native
`deliveryStatus:"Delivered"` means **US hub delivery only** on these orders,
not final Ethiopia delivery. Admin performs actual carrier booking/export and
last-mile coordination outside the app; no carrier labels or automatic tracking
feed are generated.

The checkout explicitly discloses that shipping applies to pickup and delivery,
with a separate configured final-delivery fee for delivery only;
**customs/import duties, charges and clearance are excluded** from checkout;
the destination hub records them after arrival and the recipient pays them
online before release (see "Inbound international hub"). Paid child cancellation/refund is available only
before driver assignment/hub handling under the existing cancellation rules.
Refunds use each child's locked ETB amount, including its allocated shipping;
remaining shipments are not repriced after partial cancellation. Later changes,
returns or failed international delivery require support/manual refund review.

Deploy both repositories with gates off; configure US inventory, hub, tariff,
eligible products, ETB bank account and current rate. Test actual MongoDB
transaction conflicts, bank verification/rejection, rerouting to the hub,
international carrier operations and final address coverage on staging before
enabling. Adding this code does not activate checkout, fetch live rates,
run inventory migrations or book shipments.

#### Ethiopia purchases payable in USD

This optional feature is **off by default**, independently of rides. Customers
select the Ethiopia catalog and explicitly choose ETB or USD in their cart.
Goods and quoted non-ride services are fulfilled **in Ethiopia** for the
recipient; this is not international shipping. Rides never use exchange rates.
Catalog prices, delivery charges, store sales and driver/company accounting
remain ETB. Conversion is `USD = ETB / birrPerUsd`, rounded to cents. Checkout
groups retain native totals plus `paymentAmount` and an `exchangeRate` snapshot;
child USD cents sum exactly to the group charge and are used for partial refunds.
Do not reinterpret `totalPrice` as USD in reports.

Payers may be in USA or elsewhere; domestic USD checkout still uses the Ethiopian
recipient's address and Ethiopia delivery speeds. ZIP is not required in Ethiopia.
Address suggestions retain their Google place ID in quotes and saved addresses;
the server verifies that place's coordinates and country rather than re-searching
its display text. Manual address lookups are restricted to the recipient's country.
Only the explicit Ethiopia-to-USA shipping option accepts USA recipients.

In Ethiopia, authenticated `GET /api/v1/exchange-rate/` returns current availability,
rate, applied/expiry times, revision and explanation. Admin-only endpoints:

- `PUT /exchange-rate/`: `{enabled, autoRefresh, provider}`. Toggles/provider
  changes invalidate outstanding quotes but never renew the applied timestamp.
- `POST /exchange-rate/apply`: `{birrPerUsd}`. Every successful Apply records
  a new timestamp/revision and audit entry, including an unchanged rate.
- `POST /exchange-rate/refresh`: fetch/apply the saved provider now, even when
  scheduled automation is off. Automatic successes also record unchanged rates.

A rate is valid strictly **less than 24 hours after its applied timestamp**.
New USD quotes/reservations fail at the exact 24-hour boundary (server clock).
Failures never extend expiry. The 30-second scheduler refreshes enabled,
automatic policies when expired, independently of inventory/ride enablement,
and throttles failed attempts to one per minute. A failed or slow refresh may
temporarily leave USD checkout inactive; ETB checkout remains available.
Manual updates/config changes win over an older in-flight fetch. The latest
30 successful applies include rate/source/time/provider timestamp/change flag;
latest failure/attempt information is visible to Admin. Keep server clocks
synchronized. Settings and reservations require MongoDB replica-set transactions.

Automatic providers are a **server-only registry**, not customer/Admin-entered
URLs. Set `EXCHANGE_RATE_PROVIDERS_JSON`, for example:

```json
{"daily":{"url":"https://your-approved-provider.example/latest","ratePath":"rates.ETB","asOfPath":"asOf","apiKeyEnv":"FX_PROVIDER_KEY","apiKeyHeader":"X-API-Key"}}
```

The selected response field must be **ETB for 1 USD**, not its reciprocal; use
an appropriate USD-base provider/endpoint. `asOfPath` must resolve to an ISO
timestamp or epoch milliseconds; set `timestampUnit:"seconds"` for epoch
seconds. The source timestamp must be present, not future-dated, and under
24 hours old. Same numeric values with a current source timestamp count as
successful refreshes; replaying stale provider data does not. Endpoints must
be trusted, approved HTTPS addresses, with no URL credentials or redirects.
Keys are read only from the named server environment variable. Only provider
identifiers—not endpoints/credentials—are returned to mobile. A missing or
invalid provider configuration fails explicitly; manual Apply is always available.

USD products require the per-store inventory migration, enabled vehicle delivery
configuration and product package sizes. Add `paymentCurrency:"usd"` to
`POST stores/checkouts/quote`; quote/prepare revalidate enabled/fresh policy and
revision, including unchanged-rate applies. Once prepared, rate expiry or
switching USD off does **not** prevent recovery/refunds at the saved amount.
USD cash is rejected. Bank accounts must be explicitly tagged `currency:"USD"`;
old untagged Ethiopia accounts remain ETB. Native rides/legacy bank lists do not
offer USD accounts in Ethiopia.

#### Ethiopia products shipped to USA, payable in USD

Domestic Ethiopia USD delivery remains the default. To export products, send
`paymentCurrency:"usd"` and `destinationCountry:"USA"` to
`POST stores/checkouts/quote` in the Ethiopia region, with USA recipient addresses.
ETB payment cannot be used for this route; services and passenger rides are not
exportable.

Admin configures the existing `stores/international-shipping-config` endpoint
in the Ethiopia region. Its independent `ethiopia-usa-shipping` setting contains
an Ethiopian consolidation `hub`, USD weight/volume shipping tariff and
`finalDeliveryUsd` per USA recipient. Optional `usaPickup` enables USA collection
without the final-delivery fee; international shipping and Ethiopia hub transport
remain payable. The USA region's existing reverse-route configuration is unchanged.

Approve each Ethiopia product with `exportToUSA:true` through
`PUT stores/international-products/:id`. Products default to domestic-only and
require complete packaged weight/dimensions plus legal export/import and carrier
coverage review. The server routes Ethiopia stores only to the Ethiopian hub,
never across the ocean to the recipient.

The combined USD charge is the rounded conversion of ETB products and Ethiopian
hub delivery, plus exact USD shipping and USA final delivery. Shipping is charged
once per recipient, not per pickup store. Native order totals include the ETB
equivalent for receipts; payment/refund shares retain exact saved USD cents.
Card uses the dedicated Ethiopia USD merchant; bank transfer requires an
explicit USD account and enters `bank_review` until Admin verifies the full total.
The existing Ethiopia admin payment switches control both methods. Cash and
Telebirr are not supported for USD exports.

Admin handles carrier booking and actual international/final delivery; this
feature does not purchase labels. After all store packages reach the Ethiopia
hub, shipment tracking advances `awaiting_hub -> at_hub -> shipped -> arrived_usa
-> delivered`, with carrier/tracking and final delivery proof. Import duties and
customs are charged by the USA hub after arrival (see below). Deploy backend first, configure and enable the hub/tariff,
apply a current daily exchange rate, approve products and test actual payments
and fulfillment in staging before rollout.

Ethiopia USD cards require an explicitly configured USD-capable merchant:
`STRIPE_SECRET_KEY_ETHIOPIA_USD` and matching
`STRIPE_PUBLISHABLE_KEY_ETHIOPIA_USD` (both matching `STRIPE_MODE`, live in
production). No generic or USA merchant fallback is permitted. The public key
is saved with the prepared checkout; native confirmation initializes that key
and then restores the app's usual key. Retain the same merchant credentials
while its payments/refunds are outstanding. Validate native card confirmation,
minimum Stripe amounts and merchant/currency availability in staging before
activation. No merchant onboarding or live payment verification is automatic.

For an Admin ETB-quoted Ethiopia service, owner-only
`POST stores/service-checkouts/:serviceId` creates a USD quote or returns the
already-started checkout. Existing checkout prepare/payment/confirm/cancel and
Admin bank-confirm endpoints serve both products and services. Service amounts
come only from the stored Admin quote, never a client total. Prepared service
quotes cannot be repriced, moved to another currency/country, unaccepted or
deleted; unpaid cancellation/expiry unlocks them. Submitted/paid service
payments are retained and require **support review and a manual refund process**
before cancellation; automatic service refunds are not provided. Admin verifies
the USD receipt in combined payments. Product partial refund workflows remain
automatic for cards / Admin-recorded for bank transfers.

Deploy both repositories with the gates off. Configure rates, USD accounts /
merchant and provider registry; verify real transaction concurrency, scheduler
failure/recovery, bank receipt handling and native payments on staging; then
enable through **Admin > FX Rate** in the Ethiopia region. No inventory migration, rate fetch, live
activation or deployment is performed by adding this code.

#### Inbound international hub, customs charges and final delivery

Both export routes (USA -> Ethiopia and Ethiopia -> USA) continue into a
destination workflow run by an **AdduGenet company-owned hub store** in the
destination region. Routes live in `routers/international.js`
(`/api/v1/international`) and `helpers/international-hub.js`.

1. **Shipped:** when Admin marks an origin shipment `shipped`, the server
   generates a customer tracking number (`AG-USET-...` / `AG-ETUS-...`) and
   notifies the customer, the hub store owner and destination Admins.
2. **Arrived:** the hub (or Admin) records `arrive` and the shipment enters
   customs; the origin status becomes `arrived_ethiopia` / `arrived_usa`.
3. **Charges:** the hub records customs duty, tariff, import tax/VAT,
   clearance, storage and other itemized costs in the route currency (ETB for
   USA -> Ethiopia, USD for Ethiopia -> USA). An empty list waives charges. The
   customer is notified and pays online in the origin region: Telebirr or ETB
   bank transfer for ETB, card (`STRIPE_*_ETHIOPIA_USD` merchant) or USD bank
   transfer for USD. Bank transfers enter `bank_review` until Admin confirms or
   rejects them. Charges lock once a payment starts.
4. **Collected from customs / release:** the hub can record one or more
   packages per `clear` request (`{orderIds}`); omitting `orderIds` records all
   pending packages for older clients. The shipment stays at customs until all
   active packages are recorded. The hub can release (`ready`) only once all
   active packages are collected and charges are paid or waived. Delivery packages become
   ready for dispatch; pickup packages become ready for collection.
5. **Dispatch and delivery:** the hub assigns an approved destination-region
   driver. The live route uses the driver's GPS to the assigned hub, then to
   the recipient after pickup; it uses Google Routes for road distance and ETA.
   The driver confirms pickup from the hub and delivery with a proof
   note. Pickup packages are completed with the hub `handover` action and the
   existing customer pickup confirmation. The checkout shipment then becomes
   `delivered`, and every step notifies the customer.

Endpoints, all with a JWT and `x-database-name` for the region shown:

| Who / region | Endpoint |
| --- | --- |
| Admin or hub, destination | `GET hub/access`, `GET hub/config`, `GET hub/shipments[?include=all]`, `GET hub/drivers` |
| Admin, destination | `PUT hub/config {storeId}`, `GET hub/stores`, `POST hub/shipments/:groupId/:shipmentId/reconcile {orderIds,note}` |
| Admin or hub, destination | `POST hub/shipments/:groupId/:shipmentId/:action` (`arrive`, `charges`, `clear`, `ready`, `dispatch`, `handover`) |
| Driver, destination | `GET driver/deliveries`, `POST driver/deliveries/:groupId/:shipmentId/(pickup\|deliver)`, `POST driver/deliveries/:groupId/:shipmentId/route {origin:{latitude,longitude}}` |
| Customer, origin | `POST checkouts/:groupId/shipments/:shipmentId/charges/(pay\|confirm)` |
| Admin, origin | `POST checkouts/:groupId/shipments/:shipmentId/charges/(bank-confirm\|bank-reject)` |

Admin can independently control product checkout services with
`PUT /api/v1/exchange-rate/services/:service` and `{ "enabled": true|false }`.
In Ethiopia the keys are `ethiopiaUsdDelivery` and `ethiopiaUsdExport`; in the
USA the key is `usaEtbExport`. Unset switches default on to preserve existing
behavior. Turning one off blocks new quotes and payment preparation, not
prepared payments, refunds or shipment operations. Enabled services still
require an active regional exchange policy and, for exports, shipping settings.
The Ethiopia USD quoted-service checkout is unaffected by these product switches.

Setup: in each destination region, Admin selects an approved company-owned
store as the hub (`PUT international/hub/config`). Hub and driver requests are
made in the destination region, while the server reads and writes the
checkout in the paired origin database. Override the pairing with
`INTL_ETHIOPIA_DB` (default `E_Shopping`) and `INTL_USA_DB` (default
`E_ShopUSA`). Origin `delivered` is blocked until destination charges are paid
or waived. At customs or after clearance, an Admin can verify and link eligible
orders already registered in the original checkout using the hub reconciliation
control. The action records an audit note and does not collect packages or waive
charges. If the original order records are missing, restore them from a verified
backup and investigate the checkout; reconciliation cannot recreate them.
Shipments created before this feature keep the earlier
Admin-only flow. Deploy the backend before the mobile app and website. Test
Telebirr, Stripe and bank charge payments, cross-region notifications and
driver flows in staging before rollout.

International live routes require `GOOGLE_ROUTES_API_KEY` with Routes API
enabled. The assigned hub store needs a valid location; if the saved hub
address has no matching store pin, the server verifies that address with
`GOOGLE_MAPS_API_KEY` and Geocoding API. The destination is selected on the
server for the assigned driver; route requests are limited to one every
10 seconds per driver and destination region. Missing or unverified locations
and provider errors are reported rather than replaced by straight lines.

#### Shared catalog and store-specific inventory

Store inventory is held in `StoreInventory` (unique store/product pairs), with
price, physical `countInStock`, reserved units and `minStock`. Stores choose
existing approved catalog products; category writes require Admin. A listing
can be removed only with no reserved units, without deleting the shared product.
Profile logos are optional HTTPS image URLs. Branches share the main store's
owner and reference it through `parentStore`.

Deployment requires MongoDB replica-set transactions (for example Atlas).
Deploy both backend and mobile updates before enabling the feature. In each
database, complete or cancel legacy active orders, then an Admin calls
`POST /api/v1/stores/admin/inventory/migrate` with `defaultStoreId`, or uses the
mobile AdminStores migration control. The migration atomically moves catalog
stock to its linked approved store, or to the selected default if no valid link
exists, creates the unique inventory index, and enables `store-inventory-config`.
It refuses repeat migrations and invalid quantities/prices. Legacy checkout
continues until migration; do not seed copies of global stock into every store.
After migration, new catalog products have zero availability until a store
adds inventory. Editing a catalog's old `countInStock` is not a store adjustment.
Legacy store-owner product endpoints return HTTP 409 after migration so older
clients cannot silently mutate global inventory. Deploy updated owner clients
before enabling a region. Inventory-managed updates through the legacy store
order-status endpoint use the same reservation lifecycle as normal order updates.

New API surfaces:

- Public `GET stores/directory` and `GET stores/directory/:id/products`.
- Authenticated `POST stores/checkout-availability`, with quoted `orderItems`
  (`product`, `quantity`, `price`), verified `customerLocation` and optional
  `storefrontId`. It returns an eligible whole-cart pickup or HTTP 409.
- Store-owner `GET stores/me/locations`, `PUT stores/me/locations/:id`,
  `POST stores/me/locations/:id/branches`, and
  `GET stores/me/locations/:id/inventory` or
  `PUT/DELETE stores/me/locations/:id/inventory/:productId`.
- Store-owner `GET stores/me/assignments` and
  `POST stores/me/assignments/:id/accept` or `/reject`.

Legacy main-page purchases require exact quoted prices and a single store with enough
unreserved stock for every item. All eligible stores, including the configured
default, are ranked by customer delivery distance and must meet stock/price
requirements. Storefront purchases stay within the selected root/branch family.
Branches with different prices do not contribute to that storefront's quoted
availability. Main-catalog availability sums open, approved stores' unreserved
stock; the checkout quote still verifies that a single price-matching store can
fulfill the entire cart.

Order creation reserves the complete cart transactionally and stores purchase
prices and the assigned store's identity snapshot. Pending store assignments
have five minutes to accept; rejected orders reroute immediately, and the
existing 30-second scheduler reroutes expired assignments. Driver dispatch waits
for acceptance. When no eligible replacement exists, the order explicitly stays
unassigned and the scan retries; rejected/expired stores are not offered the same
order again. Rerouting preserves customer prices and the original delivery fee.
Cancellation/deletion releases held units; completed delivery consumes them once.
Stores cannot lower physical stock below reservations or remove reserved listings.
Removing a store with branches or reservations is blocked.

Tests: `node --test tests/store-inventory.test.js tests/order-dashboard.test.js tests/fulfillment-routing.test.js`.
The inventory tests exercise selection, transaction rollback contracts, stock
predicates, branch isolation, deadlines and ownership using model doubles.
Validate transactions with a replica-set staging database before production rollout.

#### Multi-store, multi-address and vehicle delivery checkout

This is opt-in per database. First migrate store inventory, then Admin configures
`vehicle-delivery-config` through `PUT stores/delivery-config` and optional packaged sizes
through `PUT stores/delivery-products/:productId`. The mobile Admin **Vehicles**
page exposes both controls. Vehicles are `motorcycle`, `car`, `van`, `truck`;
each has `enabled`, `baseFee`, `distanceRate`, `maxWeightKg`, `maxVolumeLiters`,
`lengthCm`, `widthCm`, `heightCm`. Rates are regional currency per mile for USA
and per kilometer otherwise. Product `packageSize` uses positive `weightKg`,
`lengthCm`, `widthCm`, `heightCm` for one packaged sale unit. No sizes or fees
are inferred for unconfigured products. Capacities must be conservative usable
limits: recommendations validate total weight/volume, cargo envelope volume and
rotated parcel dimensions, not general 3-D bin packing or special handling.
Domestic checkout does not require package measurements. Admin can save any
subset of positive measurements; blank or omitted fields clear those values.
Quote lines include their `packageSize` snapshot for customer display. Missing
weight or dimensions produce `null` cargo totals, not zero; known measurements
still constrain offered vehicles. Incomplete cargo includes
`measurementsAvailable: false`, `knownWeightKg`, and `knownVolumeLiters`.
These deliveries set `requiresVehicleSelection: true` and an empty `vehicle`:
the customer must manually select an offered vehicle before reservation.
The quoted delivery fee is the lowest offered fee until a selection is made;
capacity is not guaranteed for unmeasured items. Complete sizes retain automatic
recommendations. International US-to-Ethiopia shipping still requires complete
measurements for weight-based tariffs. Newly missing measurements at reservation
require a fresh quote and manual vehicle selection.

The server requires `GOOGLE_MAPS_API_KEY` with **Geocoding** and **Distance Matrix**
enabled and billing configured. It verifies destinations/country itself and
uses driving routes without straight-line pricing fallbacks. Each destination
must match the selected shopping region. Each store needs valid pickup coordinates.

Use a **server key**, separate from the website/Android/iOS keys. Server requests
cannot use a key with Websites/HTTP-referrer restrictions. Restrict its APIs and,
where available, restrict application access to the backend host's fixed outbound
IPs. On Render, set `GOOGLE_MAPS_API_KEY` under the backend service's
**Environment**, then save/redeploy. Enable **Geocoding API**, **Distance Matrix API**
and billing in the key's own Google Cloud project. Mobile search also needs
**Places API (New)** on `GOOGLE_PLACES_API_KEY`, or on the Maps key if no separate
Places key is configured. An existing Places variable overrides the Maps key.
Keep `VITE_GOOGLE_MAPS_BROWSER_KEY` and its website restrictions unchanged.
The customer's physical country does not cause a provider permission denial.
Do not bypass address verification or replace road distances with straight-line
estimates to produce a checkout price.

Mobile delivery autocomplete passes optional `region=US|ET` to both
`rides/places/autocomplete` and `rides/places/details/:placeId`, using the recipient
country rather than the shopping database. Omitting it retains the database's
country for ride searches. Checkout still verifies the actual destination country.

Authenticated APIs (all paths below are relative to `/api/v1/stores/`):

- `GET delivery-config`; Admin-only `PUT delivery-config` and
  `PUT delivery-products/:productId` for capacities/rates and packaged sizes.
- `GET/POST delivery-addresses`, `PUT/DELETE delivery-addresses/:id` for private saved
  addresses; `GET delivery-current-address` prefills the latest order/profile.
  Addresses contain `label`, `address1`, `address2`, `city`, `zip`, `country`,
  `phone`. Deletion is owner-only and returns 404 for missing or other users'
  addresses. Order addresses are immutable snapshots, independent of saved edits
  or deletion.
  Postal code is optional for Ethiopia (`Ethiopia`, `Ethio`, `ET`, case-insensitive)
  in both address validation and persisted child orders; other countries still
  require it. This applies when reserving deliveries as well as requesting quotes.
- `POST checkouts/quote`: `cart` lines contain unique `key`, product ID,
  whole `quantity`, quoted `price`, optional `storefrontId`. `addresses` contain
  unique local `id` and address fields. `allocations` contain `key`, `addressId`,
  whole `quantity`; every cart unit must be allocated exactly once.
  Optional `deliveryMode` accepts `EXPRESS`, `STANDARD` or `SCHEDULED` and
  defaults to `STANDARD`. `SAME_DAY`/`NEXT_DAY` are rejected for new quotes (see
  "Delivery speeds" below). `scheduledFor` is required and must be a future
  date/time for `SCHEDULED`; it is rejected for other modes. The quote stores
  the delivery plan plus `deliveryWindowStart`/`deliveryWindowEnd` and a
  `deliverySnapshot` (`quotedAt`, window, `policy`, `speedSurcharge`).
  Vehicle fees remain based on the selected vehicle and route; each
  `vehicleOptions[]` entry is `{ type, fee, vehicleFee, speedSurcharge }` where
  `fee = vehicleFee + speedSurcharge` (surcharge defaults to 0). Reserving
  (`prepare`) persists the quoted window on every child order and fails with a
  conflict if the delivery policy or surcharge changed since the quote.
  Limits are 50 cart lines, 10 destinations, 100 allocations and 20 deliveries.
  This saves a ten-minute authoritative quote, without reserving stock.
  Stock allocation first selects the first eligible store in the existing
  store ranking that can fulfill the entire checkout. It must be eligible for
  every cart allocation at its quoted price and storefront scope, with enough
  unreserved stock for the combined quantity of each product across all lines
  and destinations. If no single eligible store can fulfill everything, stock
  is split using the existing nearest-first allocation and one shared budget
  across destinations. Constrained storefront lines are allocated before
  main-catalog lines so their limited supply cannot be consumed first.
  Products from the same pickup and destination share one delivery fee.
  Mixed main/storefront groups preserve the storefront branch constraint.
  New quotes also group stores for pricing when **every pair is within 500
  meters** (straight-line pickup distance) and they serve the same destination.
  Groups are formed deterministically, nearest road-distance pickup first;
  chains of nearby stores cannot join distant endpoints. Within a group, only
  deliveries using the **same selected vehicle type** share a fee. The fee
  (including the speed surcharge once) comes from that type's option at the
  store with the shortest quoted driving distance to the drop-off. Different
  vehicle types, distant stores and separate destination IDs are billed
  separately. Each option still shows its own store's unshared route price.
  `deliveries[].pricingGroup` snapshots the geographic group `key`,
  `radiusMeters`, and selected billing subgroup's `storeId`, `storeName`,
  `distanceKm`, `storeCount`, `vehicle`, `deliveryFee` (the full shared fee).
  Each delivery's `deliveryFee` is its equal share, rounded in cents with
  remainders assigned by delivery key. Child orders persist this snapshot as
  `deliveryPricingGroup`; their totals sum exactly to the parent and partial
  refunds use only that child's saved share, without repricing siblings.
  Fulfillment, stock, vehicle capacity and driver tracking remain per store,
  not a consolidated multi-stop driver route. International quotes apply this
  rule to the US hub leg per recipient; onward shipping fees are unchanged.
  Existing quotes/orders without pricing groups retain their original fees.
  Deploy the updated backend and mobile together: old mobile builds sum
  individual vehicle options and cannot preview the new shared total correctly.
- `POST checkouts/:id/prepare`: `method` is `card`, `bank` or `cash`;
  `selections` contain one `{ key, vehicle }` for each quoted delivery.
  `deliveryMode` and `scheduledFor` may be echoed from the quote; if supplied,
  they must match its saved delivery plan. Each reserved child order receives
  the quoted mode, schedule window, dispatch status and priority.
  Only server-offered suitable vehicles are accepted. Bank requires an active
  `bankAccountId` from `GET delivery-bank-accounts`. All child orders/items and
  stock reservations commit atomically. Stale price, stock, pickup coordinates
  or incompatible package/capacity changes roll back the entire checkout.
  Preparation is idempotent for the same checkout and payment method.
  Domestic USA cash reservation is accepted only with the explicit boolean
  `developmentCashOnDelivery: true` sent by a React Native `__DEV__` app,
  including when connected to the production Render API. Omitted, false or
  string flags are rejected. This is a client build/testing flag, not proof of
  development or a backend authorization boundary; do not rely on it to prevent
  custom clients from requesting cash. Debug checkouts create real reserved
  orders, not simulated payments. International ETB bank/Telebirr checkout and
  Ethiopia USD/service cash restrictions remain enforced even with the flag.
  Release apps hide cash and block submission; no server environment or live
  configuration change is performed automatically.
- `POST checkouts/:id/payment` creates/reuses a server-priced Stripe intent
  with a checkout-specific idempotency key, never a client-supplied amount.
  Stripe supports USA USD and eligible Ethiopia USD quotes with credentials
  matching `STRIPE_MODE` (live by default).
  `POST checkouts/:id/confirm` verifies Stripe status, amount received,
  currency, intent ID, checkout metadata and owner before store assignments
  become actionable. For bank payments, confirmation takes `{ sender, reference }`;
  funds stay pending until Admin verifies them. Cash confirmation activates
  Ethiopia and domestic USA development checkouts, is collected per child
  delivery, and reconciles when those deliveries finish.
- `GET checkouts` and `GET checkouts/:id` recover payments and list child
  statuses. Admin can list all with `GET checkouts?all=true`. Customer access is
  owner-scoped. Client secrets are returned only by the protected payment endpoint.
- `POST checkouts/:id/cancel` cancels an unpaid reservation. If Stripe already
  succeeded, it recovers the paid checkout instead. The 30-second scheduler
  similarly reconciles expired fifteen-minute holds. A provider outage never
  releases a potentially paid reservation. Holds without an exposed payment
  intent can be released safely; a racing intent write makes cancellation retry.
- `POST checkouts/:id/deliveries/:orderId/cancel` cancels only that delivery,
  before driver assignment. Stock releases transactionally and siblings remain
  active. Paid nonzero child totals are recorded for refund; no paid child order
  can be deleted through legacy endpoints.
- Admin `POST checkouts/:id/deliveries/:orderId/refund` reconciles/retries card
  refunds. The scheduler retries pending receipts, not failed refunds blindly.
  A failed refund requires `{ retryFailed: true }` and a new guarded attempt key.
  Lost receipts are recovered by Stripe metadata before creating any new refund;
  pending receipts are retrieved by ID until resolved.
- Admin `POST checkouts/:id/bank-confirm` records verified combined bank funds.
  Cancelled deliveries are marked for refund even if cancelled before verification.
  Admin returns bank funds manually and records `{ reference }` through
  `POST checkouts/:id/deliveries/:orderId/manual-refund`. Do not send funds again
  when a bank reservation expired: support must reconcile the original transfer.

Child orders retain the checkout ID, chosen vehicle, cargo, assigned-store
snapshot and their own destination/tracking lifecycle. Store acceptance starts
only after checkout activation and still has the five-minute response window.
Rerouting refreshes driving distance but preserves the original quoted fee and
product prices; `quotedDeliveryDistanceKm` retains the charged-route snapshot.
Vehicle-sized deliveries use an exact matching approved driver and occupy that
vehicle exclusively until completion; legacy batching remains unchanged for
other orders. Run one active dispatch process: the existing assignment queue is
process-local, so multiple independent dispatch workers require shared
serialization before enabling vehicle-capacity guarantees. Set driver vehicle
types to canonical names (supported existing
aliases include motorbike, sedan, SUV, minivan and pickup); unknown types do not
silently become motorcycles.

Validate with `node --test tests/multi-delivery.test.js tests/store-inventory.test.js tests/fulfillment-routing.test.js tests/order-dashboard.test.js`.
Tests use model/provider doubles, including atomic rollback, price/stock
constraints, quantity conservation, vehicle matching, amount verification,
recovery and partial refunds. **Replica-set transaction/concurrency validation,
real Google routes, and native Stripe payment/refund checks are still required
on staging before enabling production.** Deploy backend and mobile together;
this update does not run migration or change live settings automatically.

- Order creation and updates accept `scheduledFor` or `scheduledDeliveryDate`.
  Both represent the same ISO-8601 timestamp; conflicting values return HTTP 400.
  The database stores `scheduledFor`, and serialized orders expose both names.
- Driver queues, tracking, company-driver deliveries, and recent dashboard sales
  include the delivery mode, scheduled timestamp, and delivery window.
- Status updates that echo an unchanged schedule preserve dispatch information,
  including when the original scheduled time has passed.
- Checkout can identify its pickup store using `store`, `storeId`, or `pickupStoreId`.
  Supplied IDs are validated against the selected database before order creation.
- `GET /api/v1/stores/me/dashboard` returns the latest 20 store-scoped orders in
  `recentOrders`, including pending orders, delivery schedules, items, and totals.
  `activeOrders` includes all unfinished, non-cancelled store-scoped orders, without
  the recent-history limit or a one-year cutoff. Pending counts use this full list.
  Revenue metrics still count completed orders only; `recentCompletedOrders`
  retains the latest five completed-order summaries.
- Company-store order scope includes directly assigned orders and orders containing
  store-owned products or products with that store's `ready` fulfillment response.
  For product-linked orders, sales and units count only that store's items, not
  another store's items or delivery fees. Rejected responses do not qualify.
  Existing ready responses are supported without reassigning product ownership or
  migrating orders. Inventory remains scoped to store-owned products.
  Directly assigned company orders show and count all products, regardless of
  catalog ownership. The fulfillment product queue includes unanswered approved
  products from active assigned orders even when their catalog partner is nearby.
  Nearby company-owned products are not treated as partner coverage; ready/rejected
  products remain out of the action queue and assigned-order details retain all items.
- Existing `scheduledFor` records need no migration. Orders whose schedule or
  store association was never saved cannot be reconstructed from missing data.

### Passenger rides (regular and shared)

Ride service is a separate, initially disabled regional feature. Deploy the
matching mobile screens, configure **Admin > Rides**, and verify Google Geocoding
and Distance Matrix driving/traffic permissions before enabling requests. Admin
sets separate Economy/Comfort/Van base fares, rates per mile in USA / km in Ethiopia, minute rates, shared
discount, maximum pickup wait, maximum additional shared travel and search
radius. Configure each company car/van's usable passenger seats (excluding the
driver, 1-16). Existing drivers remain delivery-only until they opt into regular
and/or shared rides. Motorcycle/truck passenger rides are not supported.

All routes under `/api/v1/rides` require authentication and the normal regional
database header:

- `GET/PUT config`: authenticated policy read / Admin-only write. No default
  pricing is silently activated. Existing requests retain their tariff snapshot.
  Disabling requests does not strand existing riders or prevent payment.
- Per-option pricing uses `vehicleRates: { economy, comfort, van }`. Each entry
  has `enabled`; enabled entries require non-negative `baseFare`, `distanceRate`
  and `minuteRate` (at most two decimals, at least one nonzero). At least one
  option must be priced/enabled when requests are enabled. Shared discount and
  route limits remain common. Disabled entries may contain only `enabled: false`.
  No class rates are auto-derived from old global rates.
- `POST quote-options`: takes `mode` and ordered `stops`, verifies/geocodes once
  and computes one road baseline, then atomically persists and returns
  `{quotes: [...]}` for enabled Economy, Comfort and Van. Each quote has its own
  ID, `vehicleOption`, estimate and snapshotted class tariff, with a common ten-minute
  expiry. Customers explicitly select one quote and submit its ID to `:id/request`;
  the other alternatives remain unrequested. A quoted option disabled by Admin
  before submission cannot be requested. Prices do not imply driver availability.
- `POST quote`: `mode` is `regular` or `shared`; ordered `stops` contain `type`
  (`pickup`/`dropoff`), whole `passengers` and the same complete address fields
  used by delivery checkout. Server geocoding verifies country/pins. Regular
  rides allow 2-12 arranged stops with balanced passenger counts and one payer.
  A shared booking has one pickup/dropoff for its own party; separate unrelated
  bookings are pooled by the server. Quotes last ten minutes.
  With per-option pricing configured, `vehicleOption` (`economy`, `comfort`, `van`)
  is mandatory and its enabled rate is authoritative; client fares are ignored.
  The legacy global-rate path remains only for regions not yet migrated. Existing
  unclassified quotes/bookings retain their prior tariff and matching behavior.
- `POST places/current-location`: takes numeric `{latitude, longitude}` from
  device GPS, reverse geocodes with `GOOGLE_MAPS_API_KEY`, and rejects locations
  outside the selected region. Returns address fields, `currentLocation`, and
  the exact GPS point rather than moving pickup to a nearby street centroid.
  A pickup address in `POST quote` can include this `currentLocation` object;
  the server reverse geocodes it again instead of trusting client address/pin
  fields. Manual address edits must remove `currentLocation`. Other stops use
  the existing place-selection/manual-geocoding flow. Every stop's required
  `address.phone` is persisted with the quote and retained on request; this
  contact number does not update the user's account profile.
- `POST :id/request`: idempotently submits that owner's quote. Approved,
  unsuspended, online company drivers with enabled mode, adequate seats, fresh
  GPS (120 seconds), no delivery load and a suitable verified road route are
  ranked nearest-first within the configured radius. `GET /` and `GET :id`
  provide owner-scoped history/status; customers never receive other bookings'
  names, phones or stops. Driver GPS is returned only during the owner's active
  ride, not after drop-off; completed rides retain driver contact for payment.
- `GET :id` also returns `pickupEta` for assigned bookings. It uses server-side
  Google Routes (`GOOGLE_ROUTES_API_KEY`, Routes API enabled, billing required)
  with `TRAFFIC_AWARE` driving from driver GPS through every pending trip stop
  up to this booking's first remaining pickup, in the existing stop order.
  No other customer's addresses or identifiers are exposed in the ETA.
  Successful shape: `{status: "available", minutes, arrivalAt, computedAt,
  expiresAt, driverLocationUpdatedAt, stopsBeforePickup}` (dates are ISO strings).
  GPS must be less than 60 seconds old. Regional, bounded in-process caches
  coalesce concurrent requests and reuse estimates for at most 30 seconds,
  never past the source GPS freshness deadline; route/version changes invalidate
  the cache immediately. Each server process maintains its own cache.
  The route/assignment and GPS freshness are rechecked after the provider call.
  Failure shape is `{status: "unavailable", reason}`; unassigned/onboard/finished
  bookings return `pickupEta: null` without a paid routing request. Road routing
  failures do not hide the booking or fall back to straight-line distance,
  quote duration or a promised pickup deadline. Boarding delays are not included.
  Deploy the matching customer app to show the arrival countdown.
- Shared insertion preserves existing stop order and evaluates driving time,
  passenger capacity, every awaiting rider's pickup deadline and absolute
  drop-off promises. Additional insertions cannot repeatedly expand an existing
  rider's detour allowance. There are at most 12 pending stops per vehicle.
  Constraints are predictions from current road data, not a guarantee against
  traffic delays or time spent boarding. No straight-line routing substitute
  is used when Google routing fails.
- `GET me/driver` returns the authenticated company's separate ride offer,
  route and completed payments. `POST me/offers/:id/accept|reject` claims or
  immediately reroutes it. Offers expire after three minutes (earlier if the
  configured pickup window ends); expired offers are hidden and cannot be
  claimed. Claiming re-evaluates the current route and commits with optimistic
  trip-version checks. The independent 30-second scan retries waiting rides,
  expired offers and card-payment receipts, even with store inventory disabled.
  Active `riders` include the booking owner's `customerName` (name only, not the
  customer's full account) for the assigned driver's trip card.
- `POST me/start-trip` takes `{tripId}` and idempotently records `startedAt` on
  the authenticated company's active trip. A stale/different trip is rejected.
  This does not mark a pickup complete, change passenger counts or set a fare
  start time; normal next-stop boarding confirmation still controls those.
- `GET me/route`: authenticated company driver only, resolved from that driver's
  active trip (not a client-supplied booking ID). Returns a driving polyline from
  the driver's GPS through every unfinished vehicle stop in order, including
  pooled bookings. Uses `GOOGLE_ROUTES_API_KEY`; errors are explicit and stop pins
  and external navigation remain usable. Clients reload on trip version changes.
- `PUT me/vehicle` takes `{vehicleType}` (`motorcycle`, `car`, `van`, `truck`) and
  stores `pendingVehicleType`, not an approved vehicle change. Passenger dispatch
  and mode activation are blocked while a request is pending. Selecting the
  registered type cancels it. Vehicle requests/configuration are blocked during
  active passenger trips, offers or deliveries.
- `PUT admin/drivers/:id` verifies the selected `vehicleType`, clears its pending
  request, and saves `passengerSeats` (1-16 for car/van) and optional `carClass`
  (`economy`, `comfort`, or empty; cars only). Motorcycle/truck have no passenger
  seats and are reset to delivery-only modes. Changing vehicle type through older
  driver Admin forms clears the car class; use Ride settings to classify it again.
  `GET admin/drivers` and `GET me/driver` include pending type and car class.
  Class-selected bookings match the exact car class, or a van for `van`, with
  transactional rechecks at dispatch and acceptance. Unclassified cars do not
  receive class-selected bookings. Motorcycle/truck are not passenger options.
  Selected option and tariff persist through pooling, rerouting, completion and
  payment; Regular final fares use actual elapsed minutes, Shared solo route/time.
- `PUT me/modes`: explicit delivery/regular/shared booleans, at least one
  enabled. `POST me/shared-intake` with `{ open: false }` immediately removes and
  requeues accepted-but-not-picked-up shared bookings and any shared offer.
  Those accepted bookings receive a fresh replacement-pickup window. Only
  onboard riders' dropoffs remain. Disabling shared mode has the same effect;
  onboard rides always remain completable. Reopen intake explicitly after
  enabling shared mode if it was closed.
- `POST me/location` accepts authenticated numeric GPS coordinates, timestamped
  on the server. `POST me/next-stop` takes `stopKey: "<rideId>:<stopKey>"` and
  completes only the next stop after fresh GPS places the driver within 300m.
  Boarding/alighting updates onboard seats transactionally; the last stop
  completes that booking and releases the vehicle when no stops remain.
- `POST :id/cancel` is owner-only and allowed before first pickup, releasing
  route/offer locks with no fare due. An onboard/completed ride cannot be
  cancelled through this endpoint.

Payment is enabled **after completion**, independently for each booking. Regular
fares use the arranged itinerary's quoted road distance plus actual elapsed
minutes from first pickup through final dropoff; the caller pays once, including
their passengers. Shared fares use the booking's solo road distance/time,
refreshed at its own pickup, minus the agreed discount; other customers'
detours, waits and payments are never charged to this payer. Consequently the
quote is an estimate, not a guaranteed final fare.

`POST :id/payment-method` chooses card (USA native Stripe), Telebirr (Ethiopia
ETB), bank transfer (configured active account) or cash (both regions).
The selected method is stable for recovery. `POST :id/payment` returns a saved
Telebirr `paymentUrl` or existing/server-priced Stripe attempt; Stripe intents
lost before persistence are recovered by ride metadata before
creating another, including after provider idempotency retention. Confirmation
verifies intent, payer, region, amount received and currency. `POST
:id/payment-confirm` verifies card/Telebirr or saves bank `{ sender, reference }`, leaving
bank payment pending. `POST :id/received-payment` is Admin-only for bank funds
and assigned-driver/Admin-only for cash. Admin uses `GET admin/payments` and
`GET/PUT admin/drivers[/:id]` for payment verification and passenger seats.
Card payments require credentials matching `STRIPE_MODE`. Telebirr confirmation
queries the authenticated provider and verifies the saved merchant ID, ETB
currency, exact fare and transaction ID. The scheduler retries saved attempts;
neither Admin nor drivers can mark an online payment received manually.

Delivery assignment now writes the driver dispatch version and order together
in a MongoDB transaction. **Deploy on a replica set / Atlas; standalone MongoDB
cannot run these dispatch transactions.** Ride/offered vehicles and
delivery-disabled drivers are excluded from delivery selection and claims.
Manual company-driver assignment/reopening cannot bypass dispatch. Changing
vehicle type or seat capacity during a passenger trip/offer, or deleting a
driver with an active offer/trip or unpaid completed ride, is blocked.

Keep the driver app in the foreground on its dashboard or Ride screen for GPS
and offer polling; there is no background-location service in this change.
External turn-by-turn navigation must return to the app for stop confirmation.
Shared pooling can issue multiple Google road-leg lookups; provision API quota
and billing. Run a single dispatch process as above. Test with
`node --test tests/rides.test.js tests/fulfillment-routing.test.js`.
Before production enablement, verify competing ride/delivery claims on a real
replica set, live traffic routing, GPS/native navigation and native Stripe/bank/
cash recovery on staging. No live settings or migrations run automatically.

### Automatic company fallback routing

Login and profile responses determine company-store ownership by looking for an
owner's company-owned store explicitly, rather than inspecting an arbitrary first
store. Owners who also have a partner store still receive the AdminStore role flag.
Company-store ownership is checked even if the user's cached `isStoreOwner` flag
is false. Login/profile responses restore that role and report the owned store's
approval status from the selected database. Driver-only accounts with no company
store ownership do not receive store access; stored user records are not rewritten.
Validate with `node --test tests/company-profile.test.js`.

Company-owned AdminDrivers do not require a prepaid wallet balance to receive
deliveries. Commission accounting remains unchanged, but low balances do not
warn or automatically suspend company drivers. Driver selection restores approved
company profiles previously auto-suspended specifically for low balance, without
changing wallet amounts or clearing manual/other suspensions. Availability,
capacity and rejection rules still apply. Partner-driver wallet rules are unchanged.
Validate with `node --test tests/driver-wallet.test.js tests/fulfillment-routing.test.js`.
The company-driver delivery-list response includes `driverEligibility` with
approval, availability, suspension and active-capacity status. This explains why
an approved driver may still receive no offers. Admins can enable an offline
company driver's availability through the company-driver update endpoint using
`isAvailable: true`; suspension, approval and capacity checks still apply.
Validate with `node --test tests/company-driver-availability.test.js`.

- Before company-store dashboard/product requests and each scheduled retry scan,
  unfinished orders with a null or missing pickup store are reconciled within the
  selected database. This includes legacy orders with assigned drivers, picked-up
  deliveries, future schedules, and missing dispatch metadata. Selection uses the
  same partner-first/company fallback. Conditional writes only set `store`;
  drivers, fees and schedules stay unchanged. Completed/cancelled orders and
  existing store assignments are not rewritten.
- Pickup assignment prefers an approved, open partner store within 10 km of the
  customer. A valid preferred partner in that radius is retained. Otherwise the
  nearest approved, open company store is assigned with no radius limit.
- Dispatch checks approved, available, non-suspended partner drivers within 5 km
  of pickup (including eligible batch drivers), then assigns the nearest eligible
  company driver at any distance as a claim/reject offer. Active-order capacity
  still applies to claiming. If none is currently eligible, an approved default
  company driver receives the offer even when offline, full or suspended.
  Saved offers are not reassigned just because eligibility/proximity changes.
  `PUT orders/:id/company-reroute` and `PUT orders/:id/company-reject` both
  exclude that driver and release the whole unclaimed request to other eligible
  drivers. With no alternative driver, the request stays queued for later.
- Company-store fallback uses the nearest eligible store when coordinates allow
  ranking. Otherwise it retains an eligible preferred company store, or chooses
  an available company store by stable ID order. Missing coordinates are never
  treated as zero distance. Fallback queue ownership uses stable IDs when
  driver proximity cannot be ranked; claiming still needs pickup coordinates.
- Company driver offers appear in `orders/company/my-deliveries`. Claiming is
  required before assignment; accepted deliveries persist even without a live
  socket and appear in `drivers/me/queue`. Store orders appear in
  `stores/me/dashboard`. Push notifications go to the assigned company accounts.
- Refreshing the company-driver delivery list also recovers pending/failed
  deliveries that have no company offer yet, using the same dispatch service
  within the selected database. Recovery preserves nearby-partner priority,
  approval and rejection rules; it creates an offer, never auto-claims the order.
  Availability, suspension, service/ride conflicts, capacity and exact vehicle
  requirements are enforced on claim, including the transactional driver lock.
  Future scheduled deliveries remain excluded until due.
- `stores/me/assignments` and the 30-second scheduler recover unassigned legacy
  and inventory-managed orders into a durable `fallbackStore` queue. The
  inventory-config default takes priority; otherwise use an approved company
  store by proximity/stable ID, including closed stores. Storefront orders never
  cross store families. No stock is held and no response deadline runs in this
  queue. `POST stores/me/assignments/:id/accept` validates ownership, approval,
  opening status and whole-order inventory/prices, then atomically reserves and
  accepts. `/reroute` retries another store; no alternative returns 409 without
  losing the request. `/reject` marks `adminReviewRequired:"store"`.
- Final store rejection sets `adminReviewRequired` and stops scheduler
  recovery, offers and claims. The order/payment remains intact for Admin to
  cancel/delete using existing safeguards. Grouped cancellations/refunds must
  use checkout endpoints. Driver rejection instead leaves requests available to
  others. Removing a historical final driver rejection through the existing
  admin response-deletion endpoint still clears driver review and permits routing.
  No live orders are migrated or production deployment performed automatically.
  Validate with `node --test tests/store-inventory.test.js tests/fulfillment-routing.test.js tests/company-offer-response.test.js`.
- Dashboard offer recovery uses the shared conditional offer write directly,
  without waiting behind the database-wide assignment queue or a partner's
  response timer. Push notification delivery runs after persistence without
  blocking the offer response. Actual claims retain serialized capacity checks.
  Test with `node --test tests/company-offer-response.test.js`.
  Company claims likewise return after assignment persistence and capacity updates,
  without waiting on driver/store push delivery. The database-wide assignment lock
  covers each capacity check and assignment write, but is released before push
  delivery or the 30-second partner response wait. A partner retry reacquires the
  lock before selecting and assigning another driver; unrelated company claims do
  not queue behind partner decisions. Partner acceptance behavior is unchanged.
  Test with `node --test tests/fulfillment-routing.test.js tests/company-offer-response.test.js`.
- A 30-second scan retries unassigned deliveries in each allowed database and
  dispatches scheduled/next-day orders only once their delivery window starts.
  Completed, cancelled, and already assigned deliveries are excluded.
- If no pickup store is eligible, checkout still saves the order with
  `assignmentPending: true` and an explicit waiting message. The scan assigns
  pickup when a store becomes available, including for future scheduled orders,
  without dispatching their drivers early. No eligible driver leaves the order
  pending for the next scan. Existing accepted/automatically assigned deliveries
  stay in their active queues; this policy change does not unassign them.
- Checkout accepts customer coordinates as GeoJSON or `{ latitude, longitude }`,
  persists GeoJSON on the order, and resolves pickup on the server rather than
  trusting an out-of-radius client selection. Product ownership is unchanged.

Run the focused regression tests without MongoDB or external services:

```bash
node --test tests/delivery-schedule.test.js tests/order-dashboard.test.js tests/fulfillment-routing.test.js
```

## 🛠️ Tech Stack

### Early ride termination

`POST /api/v1/rides/me/rides/:id/terminate` accepts `{reason}` (1-500
characters) from the assigned company driver for an assigned/onboard booking.
The driver must report GPS within the last two minutes; proximity to the planned
destination is not required. Termination records the reason, driver, timestamp
and GPS snapshot, removes that booking's unfinished stops and releases its occupied
seats atomically. Other shared bookings remain active. No destination drop-off
or completed booking is fabricated. The driver must confirm passengers have safely
exited before using this action.

Terminated bookings appear in driver history, customer history and
`GET /api/v1/rides/admin/payments` with `paymentStatus: "review_required"`.
Payment is blocked until Admin submits
`POST /api/v1/rides/admin/terminations/:id/review` with `{fare, note}`.
The fare must be a non-negative number with at most two decimals; a non-empty
note is required. Zero sets payment to `waived`; a positive fare enables the
existing regional payment methods. The booking remains `terminated` and the
review records the Admin and timestamp. Reviews cannot be overwritten through
this endpoint. Deploy the server update before the matching mobile UI.

### Delivery speeds

- `EXPRESS`: 1-2 business days; `STANDARD`: 2-5 business days (default);
  `SCHEDULED`: unchanged. Business days are Monday-Friday with no holiday
  calendar. Counting starts on the next business day after the order date
  (weekend orders count from Monday) in the business time zone. The window
  opens at `businessDayStartHour` (9) of the earliest day and closes at
  `businessDayEndHour` (18) of the latest day. Time zone defaults to
  `Africa/Addis_Ababa` (`America/New_York` for USA databases) unless an admin
  sets `businessTimeZone`; there was no earlier regional time-zone convention.
- New orders get `dispatchStatus: scheduled` (priority 80 Express, 55
  Standard), so dispatch only routes them once `deliveryWindowStart` is due.
- Historical `SAME_DAY`/`NEXT_DAY` orders keep their mode and timing (the
  Order model default stays `SAME_DAY` so old documents are not relabelled).
  New plans reject those values unless the order already has that mode.
  Quotes created before this release still prepare with their old timing.
- `GET/PUT /api/v1/settings/delivery` `deliveryConfig` adds
  `expressMinBusinessDays`=1, `expressMaxBusinessDays`=2,
  `standardMinBusinessDays`=2, `standardMaxBusinessDays`=5 (whole numbers 1-30,
  max >= min), `businessDayStartHour`=9, `businessDayEndHour`=18,
  `businessTimeZone`="" (region default; GET also returns
  `effectiveBusinessTimeZone`), and `expressSurcharge`, `standardSurcharge`,
  `scheduledSurcharge` (default 0). Invalid PUT values return 400. A PUT that
  omits these keys keeps the stored values.
- Legacy single-order checkout (`POST /orders`) prices EXPRESS with the
  existing `sameDayBase`/`sameDayPremium`/`sameDayPerKm` fields and STANDARD
  with `nextDayBase`/`nextDayPerKm`; initial fees are unchanged.
- Vehicle multi-delivery does not charge the per-distance speed fees (vehicle
  fees already cover distance); it only adds the flat per-delivery
  `expressSurcharge`/`standardSurcharge`/`scheduledSurcharge`.

- International US-to-Ethiopia quotes (`paymentCurrency:"etb"`) reuse the same
  group fields (`deliveryMode`, `deliveryWindowStart/End`, `deliverySnapshot`
  with the USA-region policy and surcharge, per-delivery `speedSurcharge`).
  The window and surcharge apply to the US store-to-hub leg only. `international`
  and each delivery's `quotedCargo` are unchanged; child orders created at
  prepare carry `internationalShipping.shipmentId` and the quoted window.
- Hour validation: `businessDayStartHour` is a whole hour 0-23 and
  `businessDayEndHour` a whole hour 1-24, with end after start; the check also
  uses stored values for fields omitted from a PUT.
- Deployment: deploy this backend first, then the upgraded mobile app. New
  orders and quotes reject `SAME_DAY`/`NEXT_DAY` (400/conflict), so older mobile
  builds that still send them cannot place new orders until updated. Existing
  orders and in-flight quotes are unaffected.

### Checkout driving-distance configuration

USA delivery fees use miles for `E_ShopUSA` (including `E_ShoppingUSA` alias).
Existing `sameDayPerKm`, `nextDayPerKm`, and `scheduledPerKm` field names remain
compatible, but their unchanged amounts are interpreted as per-mile rates in USA.
Same-day, next-day and scheduled fees divide road kilometers by 1.609344
before multiplying by the rate. Other databases remain per-kilometer. Stored
`deliveryDistanceKm` stays in kilometers and existing order fees are preserved.

`POST /api/v1/settings/delivery/estimate-distance` requires an authenticated
session and a backend `GOOGLE_MAPS_API_KEY` authorized for **Distance Matrix API**,
with billing enabled. This is a server key, not the Android Maps SDK key or the
mobile `EXPO_PUBLIC_GOOGLE_DIRECTIONS_API_KEY`. Restrict it to the required server
APIs and stable outbound server IPs when available. `GOOGLE_ROUTES_API_KEY`
configures the separate driver Routes API endpoint, not this checkout endpoint.

The endpoint uses valid pickup-store coordinates (latitude, longitude) as the
origin, otherwise the full store address or configured delivery hub. The distance
endpoint resolves eligible pickup stores on the server using `customerLocation`
and an optional preferred `storeId`, applying the same partner-first/AdminStore
fallback as order creation. A missing/stale mobile store cache does not require a
separate hub address when an eligible registered pickup store has an origin. Missing API
configuration returns 503, missing origin returns 422, and lookup failure returns
502 with a diagnostic message. It never returns success with a null distance.
When `customerLocation` is supplied, its validated coordinates are also the driving
destination, avoiding another Google lookup of address text such as Ethiopian
shipping addresses. Both `{ latitude, longitude }` and GeoJSON-style
`{ coordinates: [longitude, latitude] }` are supported. Invalid supplied coordinates
return 400; omitted coordinates retain the address-based lookup for older clients.
`ZERO_RESULTS` indicates no driving route between the locations, not a key or
billing failure. Check both map pins, road access and local routing coverage.
`NOT_FOUND` indicates Google could not resolve one of the locations. No estimated
or straight-line distance is substituted for either failure.
Deploy changes and set environment variables on the actual API hosting service;
editing a local environment file does not configure the deployed API.

Run `node --test tests/google-distance.test.js tests/delivery-distance.test.js`
for the focused checkout distance tests.

The driver route endpoint uses `GOOGLE_ROUTES_API_KEY` and **Routes API**.
Google rejection messages are returned with key values redacted so missing API
enablement, application restrictions or billing can be diagnosed. Its rate limiter
returns the remaining cooldown in `Retry-After`. Run
`node --test tests/driver-route.test.js` for route and throttling tests.

- **Runtime**: Node.js
- **Framework**: Express.js v4.21.2
- **Database**: MongoDB with Mongoose ORM v8.10.0
- **Authentication**: JWT (express-jwt v8.5.1)
- **File Upload**: Multer v1.4.5
- **Payment Processing**: Stripe v19.1.0, Telebirr v1.2.0
- **Email Service**: Nodemailer v7.0.7
- **API Documentation**: Swagger UI Express + Swagger JSDoc
- **Security**: bcryptjs, CORS

## 📋 Prerequisites

- Node.js (v14 or higher)
- MongoDB Atlas account or local MongoDB instance
- Stripe account (for payment processing)
- Email service credentials (Gmail, SendGrid, etc.)

## 🔧 Installation

1. **Clone the repository**
   ```bash
   git clone https://github.com/Gmen2025/easy-shop-server.git
   cd easy-shop-server
   ```

2. **Install dependencies**
   ```bash
   npm install
   ```

3. **Set up environment variables**
   
   Create a `.env` file in the root directory (use `.env.example` as template):
   ```env
   # Database
   CONNECTION_STRING=mongodb+srv://username:password@cluster.mongodb.net/E_Shopping?retryWrites=true&w=majority
  DEFAULT_DB_NAME=E_Shopping
  ALLOWED_DB_NAMES=E_Shopping,E_Shopping_2
   
   # API Configuration
   API_URL=/api/v1
   secret=your-jwt-secret-key
   
   # Email Configuration (Option 1: Use service name)
   EMAIL_SERVICE=gmail
   EMAIL_User=your-email@gmail.com
   EMAIL_Pass=your-app-password
   
   # Email Configuration (Option 2: Custom SMTP)
   # SMTP_HOST=smtp.example.com
   # SMTP_PORT=587
   # SMTP_SECURE=false
   # EMAIL_User=your-email@example.com
   # EMAIL_Pass=your-password
   
   # Payment Gateways
   STRIPE_KEY=sk_test_your_stripe_secret_key
  # Optional per-database Stripe keys (recommended for multi-database setups)
  # For E_ShopUSA selected via x-database-name
  STRIPE_KEY_E_SHOPUSA=sk_test_your_usa_stripe_secret_key
  # Optional short alias fallback used by backend
  STRIPE_KEY_USA=sk_test_your_usa_stripe_secret_key
   
   TELEBIRR_BASE_URL=https://api.telebirr.com
   USE_MOCK_TELEBIRR=true
   TELEBIRR_PRIVATE_KEY=your-telebirr-private-key
   
   # Environment
   NODE_ENV=development
   PORT=3001
   ```

## 🗄️ Multi-Database Selection

- Default database is `E_Shopping`.
- Frontend can choose a database from a dropdown and send it with each API request.
- Supported request sources (priority order):
  - Header: `x-database-name`
  - Query: `?db=...`
  - Body: `databaseName`
- If the provided database is invalid or not allowed, the backend falls back to `E_Shopping`.

Example request header:

```http
x-database-name: E_Shopping_2
```

4. **Start the server**
   
   Development mode (with auto-reload):
   ```bash
   npm run dev
   ```
   
   Production mode:
   ```bash
   npm start
   ```

## 📚 API Documentation

Once the server is running, access the interactive API documentation:

- **Local**: http://localhost:3001/api-docs
- **Production**: https://easy-shop-server-wldr.onrender.com/api-docs

## 🔐 Authentication

Most endpoints require JWT authentication. To authenticate:

1. **Register a new user**: `POST /api/v1/users/register`
2. **Verify email**: Click the link sent to your email
3. **Login**: `POST /api/v1/users/login` - Returns a JWT token
4. **Use the token**: Include in Authorization header: `Bearer <your-token>`

## 📡 API Endpoints

### Products
- `GET /api/v1/products` - Get all products
- `GET /api/v1/products/:id` - Get product by ID
- `POST /api/v1/products` - Create product (Auth required)
- `PUT /api/v1/products/:id` - Update product (Auth required)
- `DELETE /api/v1/products/:id` - Delete product (Auth required)
- `GET /api/v1/products/get/featured/:count` - Get featured products
- `GET /api/v1/products/get/count` - Get product count

#### Frontend payload format (Cloudinary image)

If your app uploads directly to Cloudinary, send the returned `secure_url` in `image`.

Create product (JSON):
```json
{
  "name": "iPhone 16",
  "description": "Latest model",
  "richDescription": "Detailed description",
  "image": "https://res.cloudinary.com/<cloud>/image/upload/...",
  "brand": "Apple",
  "price": 1200,
  "category": "<CATEGORY_ID>",
  "countInStock": 10,
  "isFeatured": true
}
```

Update product image (JSON):
```json
{
  "category": "<CATEGORY_ID>",
  "image": "https://res.cloudinary.com/<cloud>/image/upload/..."
}
```

Postman collection example:
- `docs/postman_products_cloudinary.json`

### Categories
- `GET /api/v1/categories` - Get all categories
- `GET /api/v1/categories/:id` - Get category by ID
- `POST /api/v1/categories` - Create category (Auth required)
- `PUT /api/v1/categories/:id` - Update category (Auth required)
- `DELETE /api/v1/categories/:id` - Delete category (Auth required)

### Orders
- `GET /api/v1/orders` - Get all orders (Auth required)
- `GET /api/v1/orders/:id` - Get order by ID (Auth required)
- `POST /api/v1/orders` - Create order (Auth required)
- `PUT /api/v1/orders/:id` - Update order status (Auth required)
- `DELETE /api/v1/orders/:id` - Delete order (Auth required)
- `GET /api/v1/orders/get/totalsales` - Get total sales (Auth required)
- `GET /api/v1/orders/get/count` - Get order count (Auth required)
- `GET /api/v1/orders/get/userorders/:userid` - Get user orders (Auth required)

### Users
- `POST /api/v1/users/register` - Register new user
- `POST /api/v1/users/login` - Login user
- `GET /api/v1/users` - Get all users (Auth required)
- `GET /api/v1/users/:id` - Get user by ID (Auth required)
- `GET /api/v1/users/verify-email` - Verify email with token
- `POST /api/v1/users/forgot-password` - Request password reset
- `POST /api/v1/users/reset-password` - Reset password with token
- `POST /api/v1/users/resend-verification` - Resend verification email
- `GET /api/v1/users/get/count` - Get user count (Auth required)

### Payments
- `POST /api/v1/stripe/create-payment-intent` - Create Stripe payment
- `POST /api/v1/telebirr/initiate-payment` - Initiate Telebirr payment
- `POST /api/v1/telebirr/verify-payment` - Verify payment status
- `GET /api/v1/telebirr/payment-status/:transactionId` - Get payment status
- `POST /api/v1/telebirr/webhook` - Telebirr webhook endpoint

## 🌐 Deployment

The API is deployed on Render.com:
- **Production URL**: https://easy-shop-server-wldr.onrender.com

### Deploy to Render

1. Push your code to GitHub
2. Connect your repository to Render
3. Set environment variables in Render dashboard (including Cloudinary server vars)
4. Deploy using the `render.yaml` configuration

Required Cloudinary env vars on backend (Render Environment tab):
- `CLOUDINARY_CLOUD_NAME`
- `CLOUDINARY_API_KEY`
- `CLOUDINARY_API_SECRET`

Do not expose these in Expo/mobile env files.

## 📁 Project Structure

```
backend/
├── config/              # Configuration files
│   └── config.js        # Telebirr configuration
├── helpers/             # Helper utilities
│   ├── jwt.js           # JWT authentication middleware
│   └── error-handler.js # Centralized error handling
├── models/              # Mongoose schemas
│   ├── product.js
│   ├── category.js
│   ├── order.js
│   ├── order-item.js
│   └── user.js
├── routers/             # Express route handlers
│   ├── products.js
│   ├── categories.js
│   ├── orders.js
│   ├── users.js
│   ├── stripe.js
│   └── telebirr.js
├── service/             # Business logic services
│   ├── applyFabricToken.js
│   ├── createOrder.js
│   └── mockTelebirrService.js
├── utils/               # Utility functions
├── public/uploads/      # Uploaded images (local only)
├── app.js               # Express application setup
├── swagger.js           # Swagger configuration
├── package.json
└── .env.example         # Environment variables template
```

## 🔒 Security Features

- JWT token-based authentication
- Password hashing with bcryptjs
- CORS configuration with Safari support
- Email verification requirement
- Protected admin routes
- Secure payment gateway integrations

## 🧪 Testing

For testing Telebirr payments without real API calls, set:
```env
USE_MOCK_TELEBIRR=true
```

## 📧 Email Configuration

The API supports multiple email service providers:

**Using Gmail:**
```env
EMAIL_SERVICE=gmail
EMAIL_User=your-email@gmail.com
EMAIL_Pass=your-app-specific-password
```

**Using SendGrid, Mailgun, etc.:**
```env
EMAIL_SERVICE=sendgrid
EMAIL_User=apikey
EMAIL_Pass=your-api-key
```

**Using Custom SMTP:**
```env
SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_SECURE=false
EMAIL_User=your-email
EMAIL_Pass=your-password
```

## 🤝 Contributing

1. Fork the repository
2. Create your feature branch (`git checkout -b feature/AmazingFeature`)
3. Commit your changes (`git commit -m 'Add some AmazingFeature'`)
4. Push to the branch (`git push origin feature/AmazingFeature`)
5. Open a Pull Request

## 📝 License

This project is licensed under the ISC License.

## 👨‍💻 Author

**Girma Halie**
- Email: girma.m.halie19@gmail.com
- GitHub: [@Gmen2025](https://github.com/Gmen2025)

## 🙏 Acknowledgments

- Express.js team for the excellent framework
- MongoDB team for the powerful database
- Stripe and Telebirr for payment processing capabilities
- All contributors and users of this API

## 📞 Support

For support, email girma.m.halie19@gmail.com or open an issue on GitHub.

---

⭐ If you find this project helpful, please consider giving it a star on GitHub!
# Driver driving routes

`POST /api/v1/drivers/me/orders/:id/route` accepts
`{ "origin": { "latitude": 9, "longitude": 38 } }` with the driver's bearer token
and database header. Only approved, non-suspended drivers with that active
assigned order can request routes. The destination comes from the pickup store
before pickup and customer coordinates after pickup; missing coordinates return
422 rather than routing to a placeholder.

Configure `GOOGLE_ROUTES_API_KEY` in Render's server environment. Use a separate
server key restricted to **Routes API**, enable that API and billing, and restrict
to the service's outbound IP addresses where available. Never put this key in the
mobile app. Deploy the backend before using the updated driver screen.

Results contain `coordinates` (latitude/longitude objects), `distance` in km and
`duration` in minutes. Requests have a 15-second upstream timeout and a per-driver,
per-database 10-second process-local throttle (not a distributed quota). The app
refreshes once per minute. Configure Google quotas/budget alerts for additional
cost control, especially when running multiple server instances.

Validate with `node --test tests/driver-route.test.js`.
# Authentication

See [social sign-in and optional two-factor authentication](docs/authentication.md)
for API contracts, provider console setup, deployment secrets, required MongoDB
indexes, recovery behavior, and focused tests.

## Private revenue and expense tracking

The admin-only `/api/v1/financial-management` module provides owner-private
personal/business accrual ledgers, integer-minor-unit journals, transfers, savings
goals, statements and audited period locks. It is manual accounting, separate
from store/driver earnings and payouts. MongoDB replica-set transactions are
required. See the [API contract and rollout guide](docs/financial-management.md).
## Verified reviews and ride participant photos

`GET /reviews/settings` returns regional boolean `products`, `deliveries`,
`rides`, `services` switches, all off by default. Current database admins can
`PUT /reviews/settings` with one or more of these booleans. Disabled features
block public review reads and all submissions without deleting records.
Deploy both clients before enabling switches. Build the regional Review partial
unique index (`kind`, `transaction`, `author`, `subject`) before accepting writes.
Enabling a switch explicitly builds these indexes and fails without enabling it
if index creation fails.
MongoDB replica-set transactions are required: switch changes and submissions
serialize through the regional settings record; product aggregates update within
the same transaction. First verified product feedback supersedes manual catalog
rating/count values. Existing untyped store reviews remain intact.

`POST /reviews` accepts `{ kind, transaction, product?, rating, comment? }`.
Kinds: `product`, `delivery`, `rideDriver`, `rideCustomer`, `service`.
Ratings are whole numbers 1-5; comments are at most 2000 trimmed characters.
The server derives author, subject and ownership. Delivered purchases are needed
for products/delivery; completed owned requests for services; completed rides
and the actual assigned participants for reciprocal ride feedback. Reviews are
immutable and unique per author/transaction/product or subject.
`GET /reviews/context?kind=&transaction=&product=` returns the author's existing
review. `GET /reviews/products/:id` publicly returns aggregate `{ average, count }`
and the latest 50 comments without author identity. Current admins can inspect
the latest 100 records using `GET /reviews/admin?kind=`.

`GET /rides/me/customer-profile` returns the caller's optional photo and prompt
state. `PUT` accepts `{ profilePhotoUrl: HTTPS_Cloudinary_URL }` or `{ skip: true }`;
skip never blocks booking. `/cloudinary/sign` authorizes customer photo uploads
to `customer_profiles`, company-driver uploads to `driver_profiles`, and restricts
these requests to a folder-only body. Customer photo fields are excluded from
generic user queries and serialization. Assigned driver dashboards receive
customer photo/joined date/ride feedback; authorized customer ride details receive
driver feedback and car make/model/type/color/plate. Ride ratings/comments are
omitted while disabled. Older joined dates derive from the profile ObjectId's
creation timestamp, not an invented date.

Validation: `node --test tests/reviews.test.js tests/rides.test.js tests/order-dashboard.test.js`.
