type Schema = Record<string, unknown>;

function str(description: string, extra: Schema = {}): Schema {
  return { type: 'string', description, ...extra };
}

function integer(description: string, extra: Schema = {}): Schema {
  return { type: 'integer', description, ...extra };
}

function bool(description: string): Schema {
  return { type: 'boolean', description };
}

function obj(
  description: string,
  properties: Record<string, Schema>,
  required: string[] = [],
): Schema {
  return {
    type: 'object',
    description,
    additionalProperties: false,
    properties,
    ...(required.length > 0 ? { required } : {}),
  };
}

function arr(description: string, items: Schema): Schema {
  return { type: 'array', description, items };
}

function ref(name: string): Schema {
  return { $ref: `#/components/schemas/${name}` };
}

const errorSchema = obj(
  'Error returned by every failed request.',
  {
    error: str('Human-readable explanation of what went wrong.'),
    fields: {
      type: 'object',
      description: 'Optional per-field validation messages.',
      additionalProperties: str('Message for that field.'),
    },
  },
  ['error'],
);

const accountSchema = obj(
  'One customer account (a business). status is active or past_due.',
  {
    id: str('Account id.'),
    name: str('Business name shown on invoices and the website.'),
    timezone: str('IANA time zone fixed at signup; billing periods and business hours use it.'),
    status: str('active means the account may place outbound calls; past_due blocks them.', {
      enum: ['active', 'past_due'],
    }),
    sipDomain: str('SIP realm phones use when they REGISTER.'),
    internationalCalling: bool('Whether the international-calling add-on is on.'),
    callRecording: bool('Whether the call-recording add-on is on.'),
    extraExtensionSlots: integer('Extra extensions bought on top of the plan included count.'),
    plan: {
      ...obj('Current recurring plan, or null if none is assigned.', {
        id: str('Plan id.'),
        name: str('Plan name.'),
        feeCents: integer('Recurring fee in USD cents charged at the start of each 7-day period.'),
        includedExtensions: integer('How many extensions the plan includes.'),
        includedUsMinutes: integer('Shared US minutes included each period.'),
      }),
      nullable: true,
    },
    createdAt: str('When the account was created, as an ISO-8601 timestamp.'),
  },
  ['id', 'name', 'timezone', 'status', 'sipDomain'],
);

const extensionSchema = obj(
  'A staff extension. number is dialled inside the account; sipUsername is the REGISTER user.',
  {
    id: str('Extension id.'),
    number: str('Short code colleagues dial, for example 101.'),
    displayName: str('Name shown on phones, for example Kitchen.'),
    sipUsername: str('Globally unique SIP digest username returned to phones and the API.'),
    sipPassword: str('Plain SIP password. Present only at creation or reset; otherwise omitted.', {
      nullable: true,
    }),
    voicemailEnabled: bool('Whether this extension has a voicemail box.'),
    forwardMode: str('When to forward: none, always, busy, or no_answer.', {
      enum: ['none', 'always', 'busy', 'no_answer'],
    }),
    forwardTargetKind: str('extension or external when forwarding is on; otherwise null.', {
      nullable: true,
      enum: ['extension', 'external', null],
    }),
    forwardTarget: str('Extension number or E.164 when forwarding is on.', { nullable: true }),
    ringNumbers: arr(
      'Extra E.164 numbers that ring at the same time as this extension.',
      str('Simultaneous-ring destination in E.164.'),
    ),
    enabled: bool('Disabled extensions do not REGISTER and are not rung.'),
    createdAt: str('When the extension was created, as an ISO-8601 timestamp.'),
  },
  ['id', 'number', 'displayName', 'sipUsername', 'enabled'],
);

function bearer(): Schema {
  return {
    security: [{ bearerAuth: [] }],
  };
}

function jsonContent(schema: Schema, description: string): Schema {
  return {
    description,
    content: { 'application/json': { schema } },
  };
}

function wavContent(description: string): Schema {
  return {
    description,
    content: {
      'audio/wav': {
        schema: {
          type: 'string',
          format: 'binary',
          description: 'WAV bytes, 16-bit PCM mono 8 kHz.',
        },
      },
    },
  };
}

function pathId(name: string, description: string): Schema {
  return {
    name,
    in: 'path',
    required: true,
    description,
    schema: str(description),
  };
}

const flowDefinitionSchema = {
  type: 'object',
  description: 'Flow JSON with schemaVersion, entryNodeId, and nodes.',
  additionalProperties: true,
};

const okSchema = obj('Success payload.', { ok: bool('True when the change was applied.') }, ['ok']);

const flowSchema = obj(
  'A call flow. definition is present on get and save; list omits it.',
  {
    id: str('Flow id.'),
    name: str('Name unique in the account.'),
    description: str('Optional longer description of the flow.', { nullable: true }),
    publishedVersion: integer('Version inbound callers currently get, or null while a draft.', {
      nullable: true,
    }),
    latestVersion: integer('Highest saved version number, or null.', { nullable: true }),
    definition: { ...flowDefinitionSchema, nullable: true },
    createdAt: str('When the flow was created, ISO-8601.'),
    updatedAt: str('When the flow was last saved, ISO-8601.'),
  },
  ['id', 'name'],
);

const numberSchema = obj(
  'A business phone number (DID) of the account.',
  {
    id: str('Number id.'),
    e164: str('E.164, for example +15551230001.'),
    label: str('Short label shown next to the number.'),
    kind: str('local or toll_free.'),
    source: str('dev for local stock, didww when bought from the provider.'),
    flowId: str('Call flow that inbound calls run, or null.', { nullable: true }),
    paidThrough: str('End of the prepaid period, ISO-8601, or null.', { nullable: true }),
    releasedAt: str('When the number was released, ISO-8601, or null.', { nullable: true }),
    createdAt: str('When the number was added, ISO-8601.'),
  },
  ['id', 'e164'],
);

const ticketSchema = obj(
  'One support ticket of the account.',
  {
    id: str('Ticket id.'),
    subject: str('Short subject line of the ticket.'),
    description: str("What went wrong, in the customer's words."),
    status: str('open or closed.', { enum: ['open', 'closed'] }),
    createdAt: str('When the ticket was opened, ISO-8601.'),
    updatedAt: str('When the ticket was last changed, ISO-8601.'),
    closedAt: str('When it was closed, ISO-8601, or null.', { nullable: true }),
  },
  ['id', 'subject', 'status'],
);

const voicemailSchema = obj(
  'One voicemail message. Play the WAV at audioUrl (16-bit PCM mono 8 kHz).',
  {
    id: str('Message id.'),
    mailbox: str('Mailbox name, usually the extension number.'),
    folder: str('new or saved (Cisco Unity folders).'),
    callerNumber: str('Caller, if known.', { nullable: true }),
    durationSec: integer('Length in seconds.', { nullable: true }),
    isRead: bool('Whether it has been listened to on the website.'),
    createdAt: str('When the message was left, ISO-8601.'),
    audioUrl: str('Relative URL of the WAV file on this API.'),
  },
  ['id', 'mailbox', 'audioUrl'],
);

const audioSchema = obj(
  'An IVR prompt uploaded by the account. Play the WAV at audioUrl.',
  {
    id: str('Audio asset id.'),
    name: str('Name shown in the flow editor.'),
    sizeBytes: integer('Stored file size in bytes.'),
    durationMs: integer('Decoded length in milliseconds, or null.', { nullable: true }),
    createdAt: str('When the file was uploaded, ISO-8601.'),
    audioUrl: str('Relative URL of the WAV file on this API.'),
  },
  ['id', 'name', 'audioUrl'],
);

const recordingSchema = obj(
  'A call recording. Play the WAV at audioUrl (16-bit PCM mono 8 kHz).',
  {
    id: str('Recording id.'),
    callLogId: str('Call history row this recording belongs to, or null.', { nullable: true }),
    durationSec: integer('Length in seconds.', { nullable: true }),
    createdAt: str('When the recording was stored, ISO-8601.'),
    callerNumber: str('Calling party from the linked call log, or null.', { nullable: true }),
    calleeNumber: str('Called party from the linked call log, or null.', { nullable: true }),
    direction: str('incoming, outgoing, or internal from the linked call log, or null.', {
      nullable: true,
    }),
    audioUrl: str('Relative URL of the WAV file on this API.'),
  },
  ['id', 'audioUrl'],
);

const invoiceSchema = obj(
  'One invoice. Recurring charges for the next 7-day period and usage of the ended period share a row when this invoice closed a period.',
  {
    id: str('Invoice id.'),
    status: str('draft, open, paid, past_due, or void.'),
    subtotalCents: integer('Sum of line amounts in USD cents.'),
    totalCents: integer('Amount charged in USD cents.'),
    dueAt: str('When payment is due, ISO-8601, or null.', { nullable: true }),
    paidAt: str('When it was paid, ISO-8601, or null.', { nullable: true }),
    createdAt: str('When the invoice was created, ISO-8601.'),
    periodStartsAt: str('Start of the billed 7-day window, ISO-8601, or null.', {
      nullable: true,
    }),
    periodEndsAt: str('End of the billed 7-day window, ISO-8601, or null.', { nullable: true }),
    lines: arr(
      'Itemized charges: plan, extra extensions, numbers, add-ons, included US minutes, and per-call usage.',
      obj('One invoice line.', {
        id: str('Line id.'),
        kind: str('plan, extension, number, addon, usage, or credit.'),
        description: str('Human-readable line, including the call when this is usage.'),
        quantity: integer('Quantity, usually 1.'),
        amountCents: integer('Line amount in USD cents. Zero for the included-minutes summary.'),
        callLogId: str('Call this usage line came from, or null.', { nullable: true }),
      }),
    ),
  },
  ['id', 'status', 'totalCents', 'lines'],
);

function op(summary: string, description: string, extra: Schema): Schema {
  return { summary, description, ...extra };
}

function pageQueryParams(): Schema[] {
  return [
    {
      name: 'page',
      in: 'query',
      required: false,
      description: 'Page number, starting at 1. Default 1.',
      schema: integer('Page number, starting at 1.'),
    },
    {
      name: 'pageSize',
      in: 'query',
      required: false,
      description: 'Rows per page, 1–100. Default 50.',
      schema: integer('Rows per page, from 1 to 100.'),
    },
  ];
}

function pagedListFields(
  itemsKey: string,
  items: Schema,
  itemLabel: string,
): Record<string, Schema> {
  return {
    page: integer('Current page, starting at 1.'),
    pageSize: integer('Requested rows per page.'),
    total: integer(`Total matching ${itemLabel}.`),
    [itemsKey]: items,
  };
}

export function buildOpenApiDocument(): Record<string, unknown> {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Hosted PBX customer API',
      version: '1.0.0',
      description:
        'HTTP API used by the website and by course tools acting as customers. Authenticate with Authorization: Bearer <apiKey> from POST /api/v1/accounts or POST /api/v1/tokens. GET /openapi.json is this document.',
    },
    servers: [{ url: '/', description: 'This host.' }],
    tags: [
      { name: 'Accounts', description: 'Signup, login, the current account, and prices.' },
      { name: 'Extensions', description: 'Staff SIP accounts, passwords, and forwarding.' },
      { name: 'Numbers', description: 'Business phone numbers and the call flow they run.' },
      { name: 'Flows', description: 'IVR menus, ring groups, hours, and voicemail nodes.' },
      { name: 'Calls', description: 'Call history search and voicemail audio.' },
      { name: 'Billing', description: 'Published prices, invoices, saved cards, and charges.' },
      { name: 'Support', description: 'Support tickets and the caller blocklist.' },
      { name: 'Media', description: 'IVR prompts and call recordings as WAV files.' },
    ],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'Customer API key. The secret is shown once; send it as Bearer pbx_live_…',
        },
      },
      schemas: {
        Error: errorSchema,
        Account: accountSchema,
        Extension: extensionSchema,
        Flow: flowSchema,
        Number: numberSchema,
        Ticket: ticketSchema,
        Voicemail: voicemailSchema,
        Audio: audioSchema,
        Recording: recordingSchema,
        Invoice: invoiceSchema,
        PaymentMethod: obj(
          'A saved card. Only brand and last4 are stored; the number never reaches this server.',
          {
            id: str('Payment method id on this API.'),
            brand: str('Card brand, for example visa.'),
            last4: str('Last four digits of the card.'),
            isDefault: bool('True when this card is charged for invoices.'),
            createdAt: str('When the card was saved, ISO-8601.'),
          },
          ['id', 'brand', 'last4', 'isDefault'],
        ),
      },
    },
    paths: {
      '/api/v1/accounts': {
        post: op(
          'Sign up',
          'Create a business account with an admin email, password, time zone, and business name. Time zone is fixed after signup. The response includes apiKey (store it; it is shown once) and setupIntentClientSecret (the Stripe.js SetupIntent client_secret) when the payment gateway is configured so Stripe.js can collect the card in the browser. Card numbers must never be sent to this server.',
          {
            tags: ['Accounts'],
            requestBody: jsonContent(
              obj(
                'Signup fields.',
                {
                  name: str('Admin full name.'),
                  email: str('Admin email; this is the login.'),
                  password: str('Admin password, at least 10 characters.'),
                  businessName: str('Business name.'),
                  timezone: str(
                    'IANA time zone, for example America/New_York. Cannot change later.',
                  ),
                },
                ['name', 'email', 'password', 'businessName', 'timezone'],
              ),
              'Account details. A card is collected later with Stripe.js using setupIntentClientSecret.',
            ),
            responses: {
              '201': jsonContent(
                obj('Created account plus the first API key.', {
                  account: ref('Account'),
                  user: obj('The admin user.', {
                    id: str('User id.'),
                    email: str('Login email.'),
                    name: str('Display name.'),
                    role: str('Always owner for the user who signed up.'),
                  }),
                  apiKey: str('Plain API secret, shown once.'),
                  apiKeyId: str('Id of the API key row.'),
                  setupIntentClientSecret: str(
                    'Stripe.js SetupIntent client_secret used with confirmCardSetup to save a card in the browser. Null until the payment gateway is configured. Card numbers must never be sent to this server.',
                    { nullable: true },
                  ),
                }),
                'Account created.',
              ),
              '409': jsonContent(ref('Error'), 'Email already registered.'),
            },
          },
        ),
      },
      '/api/v1/tokens': {
        post: op(
          'Create an API key by logging in',
          'Exchange an owner or admin email and password for a new API key. Members cannot do this. Use this when the original key was lost. Any earlier key named login for the account is revoked so keys do not pile up. The plain apiKey is shown once.',
          {
            tags: ['Accounts'],
            requestBody: jsonContent(
              obj(
                'Login fields.',
                {
                  email: str('Owner or admin email.'),
                  password: str('Account password.'),
                },
                ['email', 'password'],
              ),
              'Credentials.',
            ),
            responses: {
              '201': jsonContent(
                obj('New API key for the account.', {
                  account: ref('Account'),
                  user: obj('The user who logged in.', {
                    id: str('User id.'),
                    email: str('Login email.'),
                    name: str('Display name.'),
                    role: str('owner or admin.'),
                  }),
                  apiKey: str('Plain API secret, shown once.'),
                  apiKeyId: str('Id of the API key row.'),
                }),
                'Key created.',
              ),
              '403': jsonContent(ref('Error'), 'Wrong email or password, or the user is a member.'),
            },
          },
        ),
      },
      '/api/v1/account': {
        get: op(
          'Get the current account',
          'Return the authenticated business, including whether it is active or past_due. Past due accounts cannot place outbound calls until the overdue invoice is paid.',
          {
            tags: ['Accounts'],
            ...bearer(),
            responses: {
              '200': jsonContent(
                obj('Current account wrapper.', { account: ref('Account') }, ['account']),
                'The authenticated account.',
              ),
            },
          },
        ),
        patch: op(
          'Update the current account',
          'Change the business name or toggle the international-calling and call-recording add-ons. Time zone is fixed at signup. Extra extension slots cannot be patched here; they are added by creating an extension beyond the plan included count.',
          {
            tags: ['Accounts'],
            ...bearer(),
            requestBody: jsonContent(
              obj('Fields to change.', {
                name: str('Business name shown on invoices and the website.'),
                internationalCalling: bool(
                  'Turn the international-calling add-on on or off. Outbound international dials are rejected with 403 while this is false.',
                ),
                callRecording: bool(
                  'Turn the call-recording add-on on or off. When true, answered calls are recorded.',
                ),
              }),
              'Patch fields. Omit those that stay the same.',
            ),
            responses: {
              '200': jsonContent(
                obj('Updated account wrapper.', { account: ref('Account') }, ['account']),
                'The account after the change.',
              ),
            },
          },
        ),
      },
      '/api/v1/account/setup-intents': {
        post: op(
          'Start saving a card',
          'Create a SetupIntent so Stripe.js can collect a card in the browser. The response includes setupIntentClientSecret (the Stripe.js SetupIntent client_secret). Confirm it with confirmCardSetup, then POST /api/v1/account/payment-methods with the SetupIntent id. Card numbers must never be sent to this server.',
          {
            tags: ['Billing'],
            ...bearer(),
            responses: {
              '201': jsonContent(
                obj(
                  'SetupIntent for Stripe.js.',
                  {
                    setupIntentId: str('SetupIntent id to send back after confirmCardSetup.'),
                    setupIntentClientSecret: str(
                      'Stripe.js SetupIntent client_secret. Pass it to confirmCardSetup in the browser.',
                    ),
                  },
                  ['setupIntentId', 'setupIntentClientSecret'],
                ),
                'Confirm this client_secret with Stripe.js, then attach the card.',
              ),
            },
          },
        ),
      },
      '/api/v1/account/payment-methods': {
        get: op(
          'List saved cards',
          'Cards saved with a SetupIntent. Only brand and last4 are returned; the full number is never stored.',
          {
            tags: ['Billing'],
            ...bearer(),
            responses: {
              '200': jsonContent(
                obj('Saved cards of this account.', {
                  paymentMethods: arr('Saved cards of this account.', ref('PaymentMethod')),
                }),
                'Saved cards.',
              ),
            },
          },
        ),
        post: op(
          'Attach a card after Stripe.js',
          'After Stripe.js confirmCardSetup succeeds, send the SetupIntent id. This stores brand and last4 only, charges any open or past_due invoices, and unblocks the account when those charges succeed.',
          {
            tags: ['Billing'],
            ...bearer(),
            requestBody: jsonContent(
              obj(
                'Confirmed SetupIntent.',
                {
                  setupIntentId: str(
                    'SetupIntent id returned by Stripe.js after confirmCardSetup.',
                  ),
                },
                ['setupIntentId'],
              ),
              'The SetupIntent must already be succeeded. Do not send a card number.',
            ),
            responses: {
              '201': jsonContent(
                ref('PaymentMethod'),
                'Card saved. Overdue invoices were charged if any existed.',
              ),
            },
          },
        ),
      },
      '/api/v1/account/payment-methods/{id}': {
        delete: op(
          'Remove a saved card',
          'Detach the card at the payment gateway and delete the local last4 record.',
          {
            tags: ['Billing'],
            ...bearer(),
            parameters: [pathId('id', 'Payment method id.')],
            responses: { '200': jsonContent(okSchema, 'Card removed.') },
          },
        ),
      },
      '/api/v1/prices': {
        get: op(
          'List prices',
          'Published USD prices: the plan (fee, included extensions, included US minutes), extra extension, local and toll-free numbers, international calling and recording add-ons, US overage per minute, incoming toll-free per minute, and customer per-minute rates by destination prefix. Show these before purchase and on invoices.',
          {
            tags: ['Billing'],
            responses: {
              '200': jsonContent(
                obj('Price catalog in USD cents.', {
                  prices: obj('Current catalog.', {
                    plan: obj('Default plan.', {
                      name: str('Plan name.'),
                      feeCents: integer('Recurring fee in USD cents.'),
                      includedExtensions: integer('Included extensions.'),
                      includedUsMinutes: integer('Included US minutes per period.'),
                    }),
                    extraExtensionCents: integer(
                      'Price of one extra extension per period, USD cents.',
                    ),
                    localNumberCents: integer('Price of a local number per period, USD cents.'),
                    tollFreeNumberCents: integer(
                      'Price of a toll-free number per period, USD cents.',
                    ),
                    internationalCallingCents: integer(
                      'International calling add-on per period, USD cents.',
                    ),
                    callRecordingCents: integer('Call recording add-on per period, USD cents.'),
                    usOveragePerMinuteCents: integer(
                      'US minutes beyond the included pool, USD cents per minute.',
                    ),
                    incomingTollFreePerMinuteCents: integer(
                      'Incoming answered toll-free charge, USD cents per minute.',
                    ),
                    destinationRates: arr(
                      'Customer per-minute prices by destination prefix. Longest matching prefix of the dialed E.164 digits wins. US rows are overage after included minutes; international rows are six times the vendor rate, at least six cents.',
                      obj(
                        'One prefix price charged to the account.',
                        {
                          prefix: str(
                            'Destination prefix of E.164 digits with no plus. Empty string is the international catch-all.',
                          ),
                          kind: str('us for NANP overage, intl for international.', {
                            enum: ['us', 'intl'],
                          }),
                          centsPerMinute: integer(
                            'Customer charge in USD cents per billable minute after 30/6.',
                          ),
                        },
                        ['prefix', 'kind', 'centsPerMinute'],
                      ),
                    ),
                  }),
                }),
                'Prices.',
              ),
            },
          },
        ),
      },
      '/api/v1/invoices': {
        get: op(
          'List invoices',
          'Invoices of the account, newest first, paged. Listing also closes any ended 7-day period so course tools see usage and the next recurring charges without a separate tick. Each invoice is itemized: plan, extra extensions, numbers, add-ons, included-minute summary, and per-call usage.',
          {
            tags: ['Billing'],
            ...bearer(),
            parameters: pageQueryParams(),
            responses: {
              '200': jsonContent(
                obj(
                  'Paged invoices, newest first.',
                  pagedListFields(
                    'invoices',
                    arr('Invoices on this page.', ref('Invoice')),
                    'invoices',
                  ),
                ),
                'Invoices.',
              ),
            },
          },
        ),
      },
      '/api/v1/invoices/{id}': {
        get: op(
          'Get one invoice',
          'One invoice with line items, including the billing period bounds when this invoice closed a period.',
          {
            tags: ['Billing'],
            ...bearer(),
            parameters: [pathId('id', 'Invoice id.')],
            responses: {
              '200': jsonContent(ref('Invoice'), 'Invoice with lines.'),
            },
          },
        ),
      },
      '/api/v1/invoices/{id}/pay': {
        post: op(
          'Charge an invoice',
          'Create a Stripe PaymentIntent off-session against the default saved card. Succeeds only for open or past_due invoices. A declined card does not remove the card on file.',
          {
            tags: ['Billing'],
            ...bearer(),
            parameters: [pathId('id', 'Invoice id.')],
            responses: {
              '200': jsonContent(
                obj('Invoice after the charge.', {
                  id: str('Invoice id.'),
                  status: str('paid when the PaymentIntent succeeded.'),
                  subtotalCents: integer('Sum of line amounts in USD cents.'),
                  totalCents: integer('Amount charged in USD cents.'),
                  dueAt: str('When payment is due, ISO-8601, or null.', { nullable: true }),
                  paidAt: str('When it was paid, ISO-8601, or null.', { nullable: true }),
                  createdAt: str('When the invoice was created, ISO-8601.'),
                }),
                'Invoice after the PaymentIntent.',
              ),
            },
          },
        ),
      },
      '/api/v1/users': {
        get: op('List users', 'Users of this account and their role (owner, admin, or member).', {
          tags: ['Accounts'],
          ...bearer(),
          responses: {
            '200': jsonContent(
              obj('User list.', {
                users: arr(
                  'Memberships.',
                  obj('One user.', {
                    id: str('User id.'),
                    email: str('Login email.'),
                    name: str('Display name.'),
                    role: str('owner, admin, or member.'),
                    createdAt: str('When the user was created, ISO-8601.'),
                  }),
                ),
              }),
              'Users.',
            ),
          },
        }),
        post: op(
          'Add a user',
          'Admins can add users to the account. Role is admin or member. The new user logs in with the given email and password.',
          {
            tags: ['Accounts'],
            ...bearer(),
            requestBody: jsonContent(
              obj(
                'New user.',
                {
                  name: str('Display name.'),
                  email: str('Login email, unique on the platform.'),
                  password: str('Password, at least 10 characters.'),
                  role: str('admin or member.', { enum: ['admin', 'member'] }),
                },
                ['name', 'email', 'password'],
              ),
              'User fields.',
            ),
            responses: {
              '201': jsonContent(
                obj('Created membership.', {
                  id: str('User id.'),
                  email: str('Login email.'),
                  name: str('Display name.'),
                  role: str('admin or member.'),
                }),
                'User added to the account.',
              ),
            },
          },
        ),
      },
      '/api/v1/api-keys': {
        get: op(
          'List API keys',
          'Active API keys. Only the prefix is shown; the secret cannot be recovered.',
          {
            tags: ['Accounts'],
            ...bearer(),
            responses: {
              '200': jsonContent(
                obj('API keys of this account.', {
                  apiKeys: arr(
                    'API keys of this account.',
                    obj('One key.', {
                      id: str('API key id.'),
                      name: str('Label shown in the dashboard.'),
                      prefix: str('First characters of the secret, for recognition.'),
                      lastUsedAt: str('Last successful request, ISO-8601, or null.', {
                        nullable: true,
                      }),
                      createdAt: str('Created at, ISO-8601.'),
                    }),
                  ),
                }),
                'Keys.',
              ),
            },
          },
        ),
        post: op(
          'Create an API key',
          'Issue a new key. The plain apiKey is in the response once.',
          {
            tags: ['Accounts'],
            ...bearer(),
            requestBody: jsonContent(
              obj('Key label.', { name: str('Label shown in the dashboard.') }, ['name']),
              'Name.',
            ),
            responses: {
              '201': jsonContent(
                obj('Created key.', {
                  id: str('API key id.'),
                  name: str('Label shown in the dashboard.'),
                  prefix: str('Prefix of the secret.'),
                  apiKey: str('Plain secret, shown once.'),
                  lastUsedAt: str('Last successful request, ISO-8601, or null.', {
                    nullable: true,
                  }),
                  createdAt: str('Created at, ISO-8601.'),
                }),
                'Created.',
              ),
            },
          },
        ),
      },
      '/api/v1/api-keys/{id}': {
        delete: op('Revoke an API key', 'Immediately reject that secret on later requests.', {
          tags: ['Accounts'],
          ...bearer(),
          parameters: [
            {
              name: 'id',
              in: 'path',
              required: true,
              description: 'API key id.',
              schema: str('API key id.'),
            },
          ],
          responses: {
            '200': jsonContent(
              obj('Success payload.', { ok: bool('True when revoked.') }),
              'Revoked.',
            ),
          },
        }),
      },
      '/api/v1/extensions': {
        get: op(
          'List extensions',
          'Staff extensions of the account, including sipUsername for REGISTER.',
          {
            tags: ['Extensions'],
            ...bearer(),
            responses: {
              '200': jsonContent(
                obj('Extension list.', { extensions: arr('Extensions.', ref('Extension')) }),
                'Extensions.',
              ),
            },
          },
        ),
        post: op(
          'Create an extension',
          'Create a staff SIP account. The response includes sipUsername and sipPassword (the password is shown only this once). Phones REGISTER with digest auth at the account sipDomain.',
          {
            tags: ['Extensions'],
            ...bearer(),
            requestBody: jsonContent(
              obj(
                'New extension.',
                {
                  number: str('2 to 6 digit short code unique in the account, for example 101.'),
                  displayName: str('Name shown on phones.'),
                },
                ['number', 'displayName'],
              ),
              'Extension fields.',
            ),
            responses: { '201': jsonContent(ref('Extension'), 'Created, with sipPassword.') },
          },
        ),
      },
      '/api/v1/extensions/{id}': {
        patch: op(
          'Update an extension',
          'Change name, enabled flag, voicemail, forwarding (always, busy, no answer) to an extension or external number, or the simultaneous-ring list.',
          {
            tags: ['Extensions'],
            ...bearer(),
            parameters: [
              {
                name: 'id',
                in: 'path',
                required: true,
                description: 'Extension id.',
                schema: str('UUID of this resource.'),
              },
            ],
            requestBody: jsonContent(
              ref('Extension'),
              'Fields to change. Omit those that stay the same.',
            ),
            responses: { '200': jsonContent(ref('Extension'), 'Updated.') },
          },
        ),
        delete: op(
          'Delete an extension',
          'Fails if a published call flow still rings this extension.',
          {
            tags: ['Extensions'],
            ...bearer(),
            parameters: [
              {
                name: 'id',
                in: 'path',
                required: true,
                description: 'Extension id.',
                schema: str('UUID of this resource.'),
              },
            ],
            responses: {
              '200': jsonContent(
                obj('Success payload.', { ok: bool('True when deleted.') }),
                'Deleted.',
              ),
            },
          },
        ),
      },
      '/api/v1/extensions/{id}/password': {
        post: op(
          'Reset the SIP password',
          'Generate a new sipPassword. The old password stops working. The new password is in the response once.',
          {
            tags: ['Extensions'],
            ...bearer(),
            parameters: [
              {
                name: 'id',
                in: 'path',
                required: true,
                description: 'Extension id.',
                schema: str('UUID of this resource.'),
              },
            ],
            responses: { '200': jsonContent(ref('Extension'), 'Includes sipPassword.') },
          },
        ),
      },
      '/api/v1/numbers': {
        get: op(
          'List phone numbers',
          'Business DIDs of the account and which call flow they run. Released numbers stay listed until their prepaid period ends.',
          {
            tags: ['Numbers'],
            ...bearer(),
            responses: {
              '200': jsonContent(
                obj('Business phone numbers of this account.', {
                  numbers: arr('Business phone numbers of this account.', ref('Number')),
                }),
                'Numbers of this account.',
              ),
            },
          },
        ),
        post: op(
          'Buy or attach a phone number',
          'Buy from search with availableDidId (and skuId when the DID provider is configured). Locally, availableDidId is a stock id from GET /numbers/available, or e164 registers a development number. The number is routed to the inbound trunk when bought from DIDWW.',
          {
            tags: ['Numbers'],
            ...bearer(),
            requestBody: jsonContent(
              obj('New number.', {
                availableDidId: str('Id from GET /api/v1/numbers/available. Preferred way to buy.'),
                skuId: str('SKU id from search; required when buying from DIDWW.'),
                e164: str('E.164 for local development stock only, when not buying from search.'),
                label: str('Optional label.'),
                flowId: str('Existing call flow id, or omit.', { nullable: true }),
                kind: str('local or toll_free.', { enum: ['local', 'toll_free'] }),
              }),
              'Buy with availableDidId from search, or attach e164 locally.',
            ),
            responses: {
              '201': jsonContent(ref('Number'), 'Number attached to the account.'),
            },
          },
        ),
      },
      '/api/v1/numbers/available': {
        get: op(
          'Search numbers for sale',
          'Search the DID provider by country ISO, region or city via area code, and kind (local or toll_free). When DIDWW keys are unset this returns local 555 stock so development still works.',
          {
            tags: ['Numbers'],
            ...bearer(),
            parameters: [
              {
                name: 'country',
                in: 'query',
                required: false,
                description: 'ISO country code, for example US. Defaults to US.',
                schema: str('ISO 3166-1 alpha-2 country code.'),
              },
              {
                name: 'areaCode',
                in: 'query',
                required: false,
                description: 'Area code or digit prefix, for example 201 or 555.',
                schema: str('Area code or partial number digits.'),
              },
              {
                name: 'kind',
                in: 'query',
                required: false,
                description: 'local or toll_free. Omit to list both.',
                schema: str('local or toll_free.', { enum: ['local', 'toll_free'] }),
              },
            ],
            responses: {
              '200': jsonContent(
                obj('Numbers that can be bought.', {
                  available: arr(
                    'Matching numbers from DIDWW or local stock.',
                    obj('One number for sale.', {
                      id: str('availableDidId to send to POST /api/v1/numbers.'),
                      e164: str('E.164 of the number.'),
                      kind: str('local or toll_free.'),
                      country: str('ISO country code.'),
                      region: str('Region or state name, if known.'),
                      city: str('City name, if known.'),
                      areaCode: str('NANP area code or similar prefix.'),
                      skuId: str('DIDWW SKU id, or a local stock SKU.'),
                    }),
                  ),
                }),
                'Available numbers.',
              ),
            },
          },
        ),
      },
      '/api/v1/numbers/{id}': {
        patch: op('Update a phone number', 'Change the label or the call flow inbound calls run.', {
          tags: ['Numbers'],
          ...bearer(),
          parameters: [
            {
              name: 'id',
              in: 'path',
              required: true,
              description: 'Number id.',
              schema: str('UUID of this resource.'),
            },
          ],
          requestBody: jsonContent(
            obj('Fields to change.', {
              label: str('Short label shown next to the number.'),
              flowId: str('Call flow id, or null to detach.', { nullable: true }),
            }),
            'Patch.',
          ),
          responses: { '200': jsonContent(ref('Number'), 'Number after the change.') },
        }),
        delete: op(
          'Release a phone number',
          'Mark the number released. It keeps working until paidThrough. A DIDWW number is terminated at the provider so it drops at the end of that cycle.',
          {
            tags: ['Numbers'],
            ...bearer(),
            parameters: [
              {
                name: 'id',
                in: 'path',
                required: true,
                description: 'Number id.',
                schema: str('UUID of this resource.'),
              },
            ],
            responses: {
              '200': jsonContent(
                obj('Success payload.', { ok: bool('True when removed.') }),
                'Removed.',
              ),
            },
          },
        ),
      },
      '/api/v1/flows': {
        get: op(
          'List call flows',
          'IVR flows of the account. publishedVersion is null while the flow is a draft.',
          {
            tags: ['Flows'],
            ...bearer(),
            responses: {
              '200': jsonContent(
                obj('Call flows of this account.', {
                  flows: arr('Call flows of this account.', ref('Flow')),
                }),
                'Flows of this account.',
              ),
            },
          },
        ),
        post: op(
          'Create a call flow',
          'Create a draft flow with an empty menu. Save a definition and publish it before callers can use it.',
          {
            tags: ['Flows'],
            ...bearer(),
            requestBody: jsonContent(
              obj(
                'New flow.',
                {
                  name: str('Name unique in the account.'),
                  description: str('Optional longer description of the flow.'),
                },
                ['name'],
              ),
              'Flow fields.',
            ),
            responses: { '201': jsonContent(ref('Flow'), 'Created draft with a blank menu.') },
          },
        ),
      },
      '/api/v1/flows/{id}': {
        get: op(
          'Get a call flow',
          'Includes the latest definition JSON (menus, ring groups, hours, voicemail, hangup).',
          {
            tags: ['Flows'],
            ...bearer(),
            parameters: [
              {
                name: 'id',
                in: 'path',
                required: true,
                description: 'Flow id.',
                schema: str('UUID of this resource.'),
              },
            ],
            responses: {
              '200': jsonContent(ref('Flow'), 'Flow including the latest definition JSON.'),
            },
          },
        ),
        patch: op(
          'Save a call flow',
          'Update name, description, and/or definition. Set publish true to make this version the one inbound callers get. Calls already in progress keep the old version.',
          {
            tags: ['Flows'],
            ...bearer(),
            parameters: [
              {
                name: 'id',
                in: 'path',
                required: true,
                description: 'Flow id.',
                schema: str('UUID of this resource.'),
              },
            ],
            requestBody: jsonContent(
              obj('Save fields.', {
                name: str('New name unique in the account.'),
                description: str('New description, or null to clear it.', { nullable: true }),
                definition: flowDefinitionSchema,
                publish: bool(
                  'True publishes the latest version to callers. False takes the flow offline.',
                ),
              }),
              'Fields to change. Omit those that stay the same.',
            ),
            responses: { '200': jsonContent(ref('Flow'), 'Flow after the save.') },
          },
        ),
        delete: op('Delete a call flow', 'Fails if a phone number still points at this flow.', {
          tags: ['Flows'],
          ...bearer(),
          parameters: [
            {
              name: 'id',
              in: 'path',
              required: true,
              description: 'Flow id.',
              schema: str('UUID of this resource.'),
            },
          ],
          responses: {
            '200': jsonContent(
              obj('Success payload.', { ok: bool('True when deleted.') }),
              'Deleted.',
            ),
          },
        }),
      },
      '/api/v1/support/tickets': {
        get: op(
          'List every open ticket',
          'Open support tickets of all accounts, newest first, paged. Only a platform operator listed in PLATFORM_ADMIN_EMAILS may call this, using a dashboard session so the website can show incoming tickets as customers open them.',
          {
            tags: ['Support'],
            ...bearer(),
            parameters: pageQueryParams(),
            responses: {
              '200': jsonContent(
                obj(
                  'Paged open tickets of every account.',
                  pagedListFields(
                    'tickets',
                    arr(
                      'Open tickets on this page.',
                      obj('One open ticket with the account that opened it.', {
                        id: str('Ticket id.'),
                        subject: str('Short subject line of the ticket.'),
                        description: str("What went wrong, in the customer's words."),
                        status: str('Always open on this list.'),
                        createdAt: str('When the ticket was opened, ISO-8601.'),
                        updatedAt: str('When the ticket was last changed, ISO-8601.'),
                        closedAt: str('Always null for open tickets.', { nullable: true }),
                        accountId: str('Account that opened the ticket.'),
                        accountName: str('Business name of that account.'),
                      }),
                    ),
                    'open tickets',
                  ),
                ),
                'Open tickets of every account.',
              ),
            },
          },
        ),
      },
      '/api/v1/tickets': {
        get: op(
          'List tickets',
          'List the account support tickets with their status (open or closed), newest first, paged. Filter with ?status=open or ?status=closed.',
          {
            tags: ['Support'],
            ...bearer(),
            parameters: [
              {
                name: 'status',
                in: 'query',
                required: false,
                description: 'open or closed. Omit to list both.',
                schema: str('Restrict to open or closed tickets.', { enum: ['open', 'closed'] }),
              },
              ...pageQueryParams(),
            ],
            responses: {
              '200': jsonContent(
                obj(
                  'Paged support tickets of this account.',
                  pagedListFields(
                    'tickets',
                    arr('Support tickets on this page.', ref('Ticket')),
                    'tickets',
                  ),
                ),
                'Tickets of this account.',
              ),
            },
          },
        ),
        post: op(
          'Open a support ticket',
          'Open a support ticket with a subject and a description. Customers open these when something fails, usually well before they leave.',
          {
            tags: ['Support'],
            ...bearer(),
            requestBody: jsonContent(
              obj(
                'New ticket.',
                {
                  subject: str('Short subject.'),
                  description: str('What went wrong.'),
                },
                ['subject', 'description'],
              ),
              'Ticket fields.',
            ),
            responses: {
              '201': jsonContent(ref('Ticket'), 'Opened ticket.'),
            },
          },
        ),
      },
      '/api/v1/tickets/{id}': {
        get: op(
          'Get a ticket',
          'One support ticket of the account, including status open or closed.',
          {
            tags: ['Support'],
            ...bearer(),
            parameters: [
              {
                name: 'id',
                in: 'path',
                required: true,
                description: 'Ticket id.',
                schema: str('UUID of this resource.'),
              },
            ],
            responses: { '200': jsonContent(ref('Ticket'), 'The requested ticket.') },
          },
        ),
      },
      '/api/v1/tickets/{id}/close': {
        post: op(
          'Close a ticket',
          'Mark the ticket closed. Customers close a ticket when the problem works again.',
          {
            tags: ['Support'],
            ...bearer(),
            parameters: [
              {
                name: 'id',
                in: 'path',
                required: true,
                description: 'Ticket id.',
                schema: str('UUID of this resource.'),
              },
            ],
            responses: {
              '200': jsonContent(ref('Ticket'), 'Ticket after it was closed.'),
            },
          },
        ),
      },
      '/api/v1/blocklist': {
        get: op(
          'List blocked callers',
          'Callers rejected before IVR or ringing. Numbers are E.164.',
          {
            tags: ['Support'],
            ...bearer(),
            responses: {
              '200': jsonContent(
                obj('Blocklist.', {
                  blocklist: arr(
                    'Entries.',
                    obj('One blocked caller.', {
                      id: str('Entry id.'),
                      callerE164: str('Blocked caller in E.164.'),
                      createdAt: str('When listed, ISO-8601.'),
                    }),
                  ),
                }),
                'Blocklist.',
              ),
            },
          },
        ),
        post: op(
          'Block a caller',
          'Add a caller E.164 to the blocklist. Listed callers are rejected.',
          {
            tags: ['Support'],
            ...bearer(),
            requestBody: jsonContent(
              obj(
                'Caller to block.',
                { callerE164: str('E.164 or a number that will be normalized.') },
                ['callerE164'],
              ),
              'Caller.',
            ),
            responses: {
              '201': jsonContent(
                obj('Created entry.', {
                  id: str('Entry id.'),
                  callerE164: str('Blocked caller in E.164.'),
                  createdAt: str('When listed, ISO-8601.'),
                }),
                'Blocked.',
              ),
            },
          },
        ),
      },
      '/api/v1/blocklist/{id}': {
        delete: op('Unblock a caller', 'Remove one blocklist entry.', {
          tags: ['Support'],
          ...bearer(),
          parameters: [
            {
              name: 'id',
              in: 'path',
              required: true,
              description: 'Blocklist entry id.',
              schema: str('UUID of this resource.'),
            },
          ],
          responses: {
            '200': jsonContent(
              obj('Success payload.', { ok: bool('True when removed.') }),
              'Removed.',
            ),
          },
        }),
      },
      '/api/v1/calls': {
        get: op(
          'Search call history',
          'Browse or search call history. With no filters this is a newest-first page of the account CDRs (tenant + started_at index). With number, from, to, direction, extension, or outcome it runs a separate search query (partial numbers use trigram indexes). Includes just-ended calls.',
          {
            tags: ['Calls'],
            ...bearer(),
            parameters: [
              {
                name: 'number',
                in: 'query',
                required: false,
                description: 'Full or partial calling or called number.',
                schema: str('Full or partial phone number digits.'),
              },
              {
                name: 'from',
                in: 'query',
                required: false,
                description: 'Start of the time range, ISO-8601.',
                schema: str('ISO-8601 timestamp bound.'),
              },
              {
                name: 'to',
                in: 'query',
                required: false,
                description: 'End of the time range, ISO-8601.',
                schema: str('ISO-8601 timestamp bound.'),
              },
              {
                name: 'direction',
                in: 'query',
                required: false,
                description: 'incoming, outgoing, or internal.',
                schema: str('incoming, outgoing, or internal.'),
              },
              {
                name: 'extension',
                in: 'query',
                required: false,
                description:
                  'Extension short code, for example 101. Matches the CDR extension field or From/To.',
                schema: str('Extension short code such as 101.'),
              },
              {
                name: 'outcome',
                in: 'query',
                required: false,
                description: 'answered, busy, no_answer, failed, or blocked.',
                schema: str('answered, busy, no_answer, failed, or blocked.'),
              },
              {
                name: 'page',
                in: 'query',
                required: false,
                description: 'Page number, starting at 1.',
                schema: integer('Page number, starting at 1.'),
              },
              {
                name: 'pageSize',
                in: 'query',
                required: false,
                description: 'Page size, 1–100, default 50.',
                schema: integer('Rows per page, from 1 to 100.'),
              },
            ],
            responses: {
              '200': jsonContent(
                obj('Paged calls, newest first.', {
                  page: integer('Current page, starting at 1.'),
                  pageSize: integer('Page size.'),
                  total: integer('Total matching calls.'),
                  calls: arr(
                    'Calls on this page.',
                    obj('One call detail record.', {
                      id: str('Call id.'),
                      direction: str('incoming, outgoing, or internal.', { nullable: true }),
                      callerNumber: str('Calling number.', { nullable: true }),
                      calleeNumber: str('Called number.', { nullable: true }),
                      didNumber: str('Account DID if this was inbound.', { nullable: true }),
                      extensionNumber: str('Extension involved, if any.', { nullable: true }),
                      startedAt: str('Start time, ISO-8601.'),
                      answeredAt: str('Answer time, ISO-8601, or null.', { nullable: true }),
                      endedAt: str('End time, ISO-8601.'),
                      durationSec: integer('Total length in seconds.'),
                      billableSec: integer('Answered time rounded with 30/6 increment.'),
                      outcome: str('answered, busy, no_answer, failed, or blocked.', {
                        nullable: true,
                      }),
                      hangupCause: str('FreeSWITCH hangup cause, or null.', { nullable: true }),
                      vendor: str('us or intl for outbound PSTN, otherwise null.', {
                        nullable: true,
                      }),
                      costCents: integer('What we pay the vendor, USD cents.'),
                      chargeCents: integer('What we bill the account, USD cents.'),
                    }),
                  ),
                }),
                'Calls.',
              ),
            },
          },
        ),
      },
      '/api/v1/voicemail': {
        get: op(
          'List voicemail',
          'Voicemail messages of the account, newest first, paged. Play the WAV at audioUrl (16-bit PCM mono 8 kHz).',
          {
            tags: ['Calls'],
            ...bearer(),
            parameters: pageQueryParams(),
            responses: {
              '200': jsonContent(
                obj(
                  'Paged voicemail of this account.',
                  pagedListFields(
                    'voicemail',
                    arr('Voicemail messages on this page.', ref('Voicemail')),
                    'voicemail messages',
                  ),
                ),
                'Voicemail messages.',
              ),
            },
          },
        ),
      },
      '/api/v1/voicemail/{id}': {
        patch: op(
          'Mark a voicemail read or unread',
          'Any member of the account can mark a message as read or unread. The unread count on the website follows this.',
          {
            tags: ['Calls'],
            ...bearer(),
            parameters: [pathId('id', 'Voicemail id.')],
            requestBody: jsonContent(
              obj('Read flag.', { isRead: bool('True after it has been listened to.') }, [
                'isRead',
              ]),
              'Set whether the message is read.',
            ),
            responses: { '200': jsonContent(ref('Voicemail'), 'Message after the change.') },
          },
        ),
        delete: op(
          'Delete a voicemail',
          'Delete the message. The change shows on the website and in *98.',
          {
            tags: ['Calls'],
            ...bearer(),
            parameters: [pathId('id', 'Voicemail id.')],
            responses: { '200': jsonContent(okSchema, 'Deleted.') },
          },
        ),
      },
      '/api/v1/voicemail/{id}/audio': {
        get: op(
          'Download voicemail audio',
          'WAV (16-bit PCM mono, 8 kHz) of one voicemail message. Authenticate with the same Bearer token as the JSON API.',
          {
            tags: ['Calls'],
            ...bearer(),
            parameters: [pathId('id', 'Voicemail id.')],
            responses: { '200': wavContent('WAV audio of the voicemail message.') },
          },
        ),
      },
      '/api/v1/recordings': {
        get: op(
          'List call recordings',
          'WAV recordings of calls for accounts that bought the recording add-on, newest first, paged. Empty until recording is enabled and calls are stored.',
          {
            tags: ['Media'],
            ...bearer(),
            parameters: pageQueryParams(),
            responses: {
              '200': jsonContent(
                obj(
                  'Paged call recordings of this account.',
                  pagedListFields(
                    'recordings',
                    arr('Call recordings on this page.', ref('Recording')),
                    'recordings',
                  ),
                ),
                'Call recordings.',
              ),
            },
          },
        ),
      },
      '/api/v1/recordings/{id}/audio': {
        get: op(
          'Download a call recording',
          'WAV (16-bit PCM mono, 8 kHz) of one recorded call. Authenticate with the same Bearer token as the JSON API.',
          {
            tags: ['Media'],
            ...bearer(),
            parameters: [pathId('id', 'Recording id.')],
            responses: { '200': wavContent('WAV audio of the recorded call.') },
          },
        ),
      },
      '/api/v1/audio': {
        get: op(
          'List IVR audio prompts',
          'WAV files the account uploaded for menus and announcements. Call flows refer to these by id.',
          {
            tags: ['Media'],
            ...bearer(),
            responses: {
              '200': jsonContent(
                obj('IVR prompts of this account.', {
                  audio: arr('Uploaded WAV prompts of this account.', ref('Audio')),
                }),
                'Audio prompts.',
              ),
            },
          },
        ),
        post: op(
          'Upload an IVR audio prompt',
          'Upload a WAV prompt (16-bit PCM mono 8 kHz, at most 10 MB) as multipart form fields name and file. The id is used from call-flow play nodes.',
          {
            tags: ['Media'],
            ...bearer(),
            requestBody: {
              description: 'Multipart form with the display name and the WAV file.',
              content: {
                'multipart/form-data': {
                  schema: obj(
                    'Upload fields.',
                    {
                      name: str('Name shown in the flow editor.'),
                      file: {
                        type: 'string',
                        format: 'binary',
                        description: 'WAV bytes, 16-bit PCM mono 8 kHz.',
                      },
                    },
                    ['name', 'file'],
                  ),
                },
              },
            },
            responses: { '201': jsonContent(ref('Audio'), 'Stored prompt.') },
          },
        ),
      },
      '/api/v1/audio/{id}': {
        delete: op(
          'Delete an IVR audio prompt',
          'Fails if a published call flow still plays this file. Unlink it from the flow first.',
          {
            tags: ['Media'],
            ...bearer(),
            parameters: [pathId('id', 'Audio asset id.')],
            responses: { '200': jsonContent(okSchema, 'Deleted.') },
          },
        ),
      },
      '/api/v1/audio/{id}/audio': {
        get: op(
          'Download an IVR audio prompt',
          'WAV (16-bit PCM mono, 8 kHz) of one uploaded prompt. Authenticate with the same Bearer token as the JSON API.',
          {
            tags: ['Media'],
            ...bearer(),
            parameters: [pathId('id', 'Audio asset id.')],
            responses: { '200': wavContent('WAV audio of the prompt.') },
          },
        ),
      },
    },
  };
}
