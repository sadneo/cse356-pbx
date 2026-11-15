# User flows

- `->` is a direct call. `~>` is an event sent over RabbitMQ.
- Login checks are left out. Calls from logged-in users also check the session with identity and, for
  most services, check with billing that the account is paid. Unpaid accounts get HTTP 402.
- **(admin)** marks flows that need an admin.
- **(WIP)** marks flows where the backend exists but the phone-system side does not call it yet.

Creating an account does not call billing. The billing account is created when the user starts card
setup.

## IAM

- User can create an account (business + admin user). `identity`
- User can log in or log out. `identity`
- Operator can log in or log out. `identity` (the deployment must set `OPERATOR_PASSWORD_HASH`)
- **(admin)** Admin can list users or add a member. `identity`

## Billing: onboarding and cards

- **(admin)** User can start card setup. `billing -> identity (timezone) -> Stripe (create customer, SetupIntent)`
- Browser saves the card. `browser (Stripe.js) -> Stripe`, so card numbers never reach our servers.
- **(admin)** User finishes signup and pays the first bill.
  - Charged right away, once: the base plan, prorated to the end of the period.
  - Path: `billing -> Stripe (check card) -> signup invoice -> Stripe (charge) -> account active ~> telephony (calls allowed)`
- **(admin)** User can change their card. `billing -> Stripe (new SetupIntent)`, then on completion
  `billing -> Stripe (retry charges on overdue invoices) ~> telephony (unblock calls)`
- Background job retries abandoned signups. `billing -> Stripe`

## Billing: purchases

- **(admin)** User can buy an add-on:
  - an extra extension
  - international calling
  - call recording

  Each one is charged right away, prorated to the end of the period. `billing -> Stripe`

- **(admin)** User can cancel an add-on (stops renewal; it keeps working until the period ends). `billing`
- **(admin)** User can pay an open invoice by hand. `billing -> Stripe`
- **(admin)** User can list or view invoices, see usage totals, and list charged call legs. `billing`
- Anyone can view the price list. `billing`
- Operator can compare our prices and costs with other groups' prices and change the live price
  list. `identity <- billing -> other groups`
- User can check whether the account is active or past due. `billing`

## Billing: scheduled

- At each period end (7 days, account time zone), the user is charged for all services: the next
  period's recurring items plus the last period's calls, itemized.
  - Path: `billing (close the period, create the invoice) -> Stripe`
  - Failed charges retry every 15 minutes.
- Unpaid 24 hours after the period ends: account goes past due and outgoing calls are blocked.
  `billing ~> telephony`
- Calls get priced. `telephony ~> billing (rate: included minutes, then per minute) ~> calls-media (cost/charge added to call history)`

## Phone numbers

- User can search available numbers. `provisioning -> DIDWW`
- User can list their numbers. `provisioning`
- **(admin)** User can buy a number.
  - Charged right away, prorated.
  - Path: `provisioning -> DIDWW (check offer, trunk) -> billing (subscription) -> Stripe -> DIDWW (place order) -> DIDWW (route to our trunk) -> billing (mark subscription active)`
  - If the provider fails: `provisioning -> billing (refund/credit)`
- **(admin)** User can check an order's status. `provisioning (-> DIDWW for orders still in progress)`
- **(admin)** User can release a number. `provisioning -> billing (stop renewal)`
  - At period end: `provisioning -> billing -> DIDWW (unroute, cancel renewal)`
- Background job keeps renewals in sync. `provisioning -> billing -> DIDWW (turn renewal on)`

## Extensions and softphone

- **(admin)** User can create or update an extension (SIP password is returned only on create).
  - Path: `pbx -> identity (check the assigned user is in the business) ~> telephony (SIP directory) + calls-media (voicemail box)`
- User can list extensions. `pbx`
- User can check that an extension has reached the phone system. `telephony`
- User opens the softphone.
  - `pbx` (SIP credentials for their own extension)
  - Then: `browser -> Kamailio (register over WebSocket; checks the password against telephony's database view)`

## Calls

- Phone registers. `desk phone -> Kamailio -> telephony's database view`
- Call between two extensions in the same business. `phone -> Kamailio -> RTPEngine -> phone`
- **(WIP)** Feature or outside call. `phone -> Kamailio -> FreeSWITCH -> telephony (call plan; blocked if past due)`
- **(WIP)** Before each outside call leg: `FreeSWITCH -> telephony (allowed?)`
- Call ends. `FreeSWITCH -> telephony (call record) ~> calls-media (history) + billing (pricing)`
- User can search call history or open one call (recordings shown to admins only). `calls-media`

## Media

- User can upload, list, play or delete greetings. `calls-media -> Garage (object storage)`
- **(admin)** User can list, play or delete recordings. `calls-media -> Garage`
- **(WIP)** Recording is stored. `FreeSWITCH -> calls-media -> Garage`
- User can list or update voicemail boxes, list messages, and play, save or delete them.
  `calls-media (-> Garage)`
- **(WIP)** Caller leaves voicemail, or a user dials `*98`. `FreeSWITCH -> calls-media -> Garage`

## Support

- User can open, list, view or close a support ticket. `identity`
- Operator can see all open tickets as they come in. `identity`
