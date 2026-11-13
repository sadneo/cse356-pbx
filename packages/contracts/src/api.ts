import { oc, type InferContractRouterOutputs } from "@orpc/contract";
import { z } from "zod";

// Configure before schema construction, including when Vite hoists shared contract chunks.
if ("document" in globalThis) z.config({ jitless: true });

export const id = z.uuid().describe("Globally unique resource identifier.");
const text = z.string().min(1).max(200);
const password = z
  .string()
  .min(8)
  .max(256)
  .describe("Website password, at least eight characters.");
const email = z
  .email()
  .max(254)
  .transform((value) => value.toLowerCase())
  .describe("User email address, unique across businesses.");
const empty = z.object({}).describe("No input parameters.");
const ok = z
  .object({ ok: z.literal(true).describe("Whether the operation succeeded.") })
  .describe("Operation result.");

export const supportTicketInput = z
  .object({
    subject: z.string().trim().min(1).max(200).describe("Short description of the problem."),
    description: z.string().trim().min(1).max(4000).describe("Details of the problem."),
  })
  .strict();
const ticketStatus = z.enum(["open", "closed"]).describe("Whether the ticket remains open.");
export const ticketListInput = z
  .object({
    status: z
      .enum(["open", "closed", "all"])
      .default("all")
      .describe("Ticket status filter; all includes open and closed."),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(100)
      .default(50)
      .describe("Page size, from 1 to 100."),
    cursor: z
      .string()
      .max(500)
      .optional()
      .describe("Opaque continuation cursor from the previous page."),
  })
  .strict();
export const ticketCursor = z.tuple([z.iso.datetime(), id]);
const ticketSummary = z
  .object({
    id,
    businessId: id.describe("Business that owns the ticket."),
    businessName: z.string().describe("Business display name."),
    openedBy: z
      .object({ id, name: z.string().describe("Opening user's display name.") })
      .describe("User who opened the ticket."),
    subject: supportTicketInput.shape.subject,
    status: ticketStatus,
    createdAt: z.iso.datetime().describe("When the ticket was opened, in UTC."),
    closedAt: z.iso
      .datetime()
      .nullable()
      .describe("When the ticket was closed, or null while open."),
    closedByUserId: id.nullable().describe("User who closed the ticket, or null while open."),
  })
  .describe("Support ticket summary.");
const ticketDetail = ticketSummary.extend({ description: supportTicketInput.shape.description });
const ticketPage = z.object({
  items: z.array(ticketSummary).describe("Visible tickets, newest first."),
  nextCursor: z.string().nullable().describe("Next-page cursor, or null at the end."),
});

export const actorSchema = z
  .object({
    userId: id.describe("Authenticated user identifier."),
    businessId: id.describe("The user's sole business identifier."),
    role: z.enum(["admin", "member"]).describe("Business administrator or member."),
    name: text.describe("User display name."),
  })
  .describe("Authenticated website identity.");

export const userSchema = z
  .object({
    id: id.describe("User identifier."),
    name: text.describe("User display name."),
    email: z.string().describe("Normalized email address."),
    role: z.enum(["admin", "member"]).describe("Business role."),
  })
  .describe("A business user; contains no password material.");

const session = z
  .object({
    token: z
      .string()
      .describe(
        "Session token for REST Bearer authentication; a matching HttpOnly cookie is also set for browsers.",
      ),
    actor: actorSchema,
  })
  .describe("Successful login and session creation.");

const operation = (
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: `/${string}`,
  description: string,
  successStatus = 200,
) =>
  oc.route({
    method,
    path,
    description,
    successStatus,
    spec: (spec) =>
      path === "/auth/login" || path === "/auth/signup" || path === "/operator/auth/login"
        ? { ...spec, security: [] }
        : path.startsWith("/operator/")
          ? { ...spec, security: [{ operatorCookie: [] }, { operatorBearer: [] }] }
          : spec,
  });

export const identityApi = {
  auth: {
    signup: operation(
      "POST",
      "/auth/signup",
      "Create a business and its administrator, then complete billing card setup and the prorated first payment through /billing/setup-intents. Authentication, billing, and support remain available throughout onboarding; other customer operations return HTTP 402 until the first payment is confirmed.",
      201,
    )
      .input(
        z.object({
          businessName: text.describe("Business display name."),
          name: text.describe("Administrator display name."),
          timezone: text
            .refine((value) => {
              try {
                new Intl.DateTimeFormat("en", { timeZone: value });
                return true;
              } catch {
                return false;
              }
            }, "Invalid timezone")
            .describe("Immutable IANA business timezone."),
          email,
          password,
        }),
      )
      .output(session),
    login: operation(
      "POST",
      "/auth/login",
      "Log in with a website email and password; creates a session usable through cookies or Bearer authentication.",
    )
      .input(
        z.object({ email, password: z.string().min(1).max(256).describe("Website password.") }),
      )
      .output(session),
    logout: operation(
      "POST",
      "/auth/logout",
      "Revoke the current session and clear its browser cookie.",
    )
      .input(empty)
      .output(ok),
    me: operation("GET", "/auth/me", "Return the currently authenticated user and business.")
      .input(empty)
      .output(actorSchema),
  },
  users: {
    list: operation("GET", "/users", "List the business's users. Administrator only.")
      .input(empty)
      .output(z.array(userSchema).describe("Business users.")),
    create: operation(
      "POST",
      "/users",
      "Create a member in the administrator's business with an initial password. Administrator only.",
      201,
    )
      .input(z.object({ name: text.describe("Member display name."), email, password }).strict())
      .output(userSchema),
  },
  support: {
    tickets: {
      create: operation(
        "POST",
        "/support/tickets",
        "Open a support ticket in the authenticated user's business. Available before payment. All users in the business can view and close it.",
        201,
      )
        .input(supportTicketInput)
        .output(ticketDetail),
      list: operation(
        "GET",
        "/support/tickets",
        "List the authenticated business's support tickets, including tickets opened by other users. Available before payment.",
      )
        .input(ticketListInput)
        .output(ticketPage),
      get: operation(
        "GET",
        "/support/tickets/{id}",
        "Read a support ticket in the authenticated user's business. Inaccessible and missing tickets return 404.",
      )
        .input(z.object({ id }).strict())
        .output(ticketDetail),
      close: operation(
        "POST",
        "/support/tickets/{id}/close",
        "Close a ticket in the authenticated user's business. Any business user may close it. Repeating preserves the original closer and closure time.",
      )
        .input(z.object({ id }).strict())
        .output(ticketDetail),
    },
  },
};

export const operatorApi = {
  operator: {
    auth: {
      login: operation(
        "POST",
        "/operator/auth/login",
        "Log in with the reserved operator username and deployment-managed password. Creates a separate eight-hour operator session; does not grant business-user access.",
      )
        .input(
          z
            .object({
              username: z.literal("operator").describe("Reserved provider username."),
              password: z
                .string()
                .min(1)
                .max(256)
                .describe("Deployment-managed operator password."),
            })
            .strict(),
        )
        .output(
          z.object({
            token: z
              .string()
              .describe(
                "Operator session token for Bearer authentication; also set in an HttpOnly operator cookie.",
              ),
          }),
        ),
      me: operation(
        "GET",
        "/operator/auth/me",
        "Check the operator session. Customer sessions are not accepted.",
      )
        .input(empty)
        .output(
          z.object({
            username: z.literal("operator").describe("Authenticated provider username."),
          }),
        ),
      logout: operation(
        "POST",
        "/operator/auth/logout",
        "Revoke the supplied operator session and clear its cookie, including expired or already-revoked sessions.",
      )
        .input(empty)
        .output(ok),
    },
    support: {
      tickets: {
        list: operation(
          "GET",
          "/operator/support/tickets",
          "List support tickets across all businesses. Operator session required; read-only provider access. Defaults to open tickets.",
        )
          .input(ticketListInput.extend({ status: ticketListInput.shape.status.default("open") }))
          .output(ticketPage),
        get: operation(
          "GET",
          "/operator/support/tickets/{id}",
          "Read a support ticket from any business. Operator session required.",
        )
          .input(z.object({ id }).strict())
          .output(ticketDetail),
      },
    },
  },
};

const dialNumber = z
  .string()
  .regex(/^\d{2,8}$/)
  .describe("Internal number of an extension, ring group, or IVR menu in the same business.");
const destination = z
  .union([dialNumber, id])
  .describe(
    "Where the call goes: an internal number, or the id of a ring group or IVR menu in the same business (which may have no number).",
  );

export const extensionSchema = z
  .object({
    id,
    businessId: id.describe("Owning business identifier."),
    assignedUserId: id
      .nullable()
      .describe("Assigned business user, or null for an unassigned extension."),
    number: z
      .string()
      .regex(/^\d{2,8}$/)
      .describe("Short extension number, unique inside the business."),
    displayName: text.describe("Extension display name."),
    sipUsername: z.string().describe("Globally unique SIP authentication username."),
    enabled: z.boolean().describe("Whether this extension may authenticate."),
    forwardAlways: destination
      .nullable()
      .describe("Destination that receives every call, or null to ring this extension."),
    forwardBusy: destination
      .nullable()
      .describe("Destination that receives calls while every device is busy, or null."),
    forwardNoAnswer: destination
      .nullable()
      .describe("Destination that receives unanswered or offline calls, or null."),
    revision: z
      .int()
      .positive()
      .describe(
        "Configuration revision; compare with the runtime revision to observe provisioning.",
      ),
  })
  .describe("Extension configuration without SIP authentication secrets.");

export const extensionSnapshotSchema = extensionSchema.extend({
  // Snapshots published before forwarding existed omit these fields.
  forwardAlways: extensionSchema.shape.forwardAlways.default(null),
  forwardBusy: extensionSchema.shape.forwardBusy.default(null),
  forwardNoAnswer: extensionSchema.shape.forwardNoAnswer.default(null),
  sipHa1: z
    .string()
    .regex(/^[0-9a-f]{32}$/)
    .describe("Secret SIP digest HA1, never included in public extension listings."),
});

export const softphoneSchema = z
  .object({
    extensionId: id,
    number: z.string().describe("Assigned extension's short number."),
    displayName: z.string().describe("Assigned extension's display name."),
    sipUsername: z.string().describe("SIP authentication username."),
    realm: z.string().describe("Shared SIP domain and digest realm."),
    authorizationHa1: z
      .string()
      .describe("Secret SIP digest HA1 for SIP.js; keep in memory, never log or persist."),
    wsUrl: z.url().describe("Kamailio WebSocket signaling URL."),
  })
  .describe("Sensitive browser softphone bootstrap for the caller's assigned extension only.");

const ringGroupConfig = z
  .object({
    kind: z.literal("ring_group").describe("Ring group: rings member extensions."),
    strategy: z
      .enum(["simultaneous", "sequential"])
      .describe("Ring all members at once, or one after another in list order."),
    members: z
      .array(
        z
          .object({
            number: dialNumber.describe("Extension number to ring."),
            seconds: z.int().min(5).max(120).describe("How long this member rings."),
          })
          .describe("Ring group member."),
      )
      .min(1)
      .max(20)
      .describe("Members in ring order."),
    noAnswerDestination: destination
      .nullable()
      .describe("Destination when no member answers, or null to hang up."),
  })
  .describe("Ring group settings.");

const ivrMenuConfig = z
  .object({
    kind: z.literal("ivr_menu").describe("IVR menu: routes the caller by keypad digit."),
    entries: z
      .record(z.string().regex(/^[0-9*#]$/), destination)
      .describe(
        "Map from a single keypad digit (0-9, *, #) to its destination; a menu id nests that menu.",
      ),
    timeoutSeconds: z
      .int()
      .min(1)
      .max(30)
      .describe("Seconds to wait for a digit after the greeting."),
    repeats: z
      .int()
      .min(0)
      .max(5)
      .describe(
        "Times the menu replays after a timeout or invalid digit before taking the action.",
      ),
    timeoutDestination: destination
      .nullable()
      .describe("Destination when the caller never presses a digit, or null to hang up."),
    invalidDestination: destination
      .nullable()
      .describe("Destination after repeated invalid digits, or null to hang up."),
  })
  .describe("IVR menu settings. The greeting is a placeholder tone until greeting upload exists.");

export const callFeatureConfigSchema = z.discriminatedUnion("kind", [
  ringGroupConfig,
  ivrMenuConfig,
]);

const callFeatureFields = {
  number: dialNumber
    .nullable()
    .describe(
      "Internal number that dials this feature, unique in the business, or null for a feature reached only from other destinations (such as a nested menu).",
    ),
  name: text.describe("Feature display name."),
  config: callFeatureConfigSchema,
};

export const callFeatureSchema = z
  .object({
    id,
    businessId: id.describe("Owning business identifier."),
    ...callFeatureFields,
    revision: z.int().positive().describe("Configuration revision."),
  })
  .describe("Ring group or IVR menu, reached by internal number or from other destinations.");

export const callFeatureSnapshotSchema = callFeatureSchema.extend({
  deleted: z.boolean().describe("Whether this snapshot removes the feature."),
});

export const pbxApi = {
  callFeatures: {
    list: operation("GET", "/call-features", "List the business's ring groups and IVR menus.")
      .input(empty)
      .output(z.array(callFeatureSchema).describe("Business call features.")),
    create: operation(
      "POST",
      "/call-features",
      "Create a ring group or IVR menu. Its number, if any, must be free among the business's extensions and features, and every destination must exist. Administrator only; changes reach telephony asynchronously.",
      201,
    )
      .input(z.object(callFeatureFields).strict())
      .output(callFeatureSchema),
    update: operation(
      "PATCH",
      "/call-features/{id}",
      "Replace a ring group or IVR menu's number, name, and settings. Administrator only.",
    )
      .input(z.object({ id, ...callFeatureFields }).strict())
      .output(callFeatureSchema),
    delete: operation(
      "DELETE",
      "/call-features/{id}",
      "Delete a ring group or IVR menu. Destinations that dialed its number stop connecting. Administrator only.",
    )
      .input(z.object({ id }).strict())
      .output(ok),
  },
  extensions: {
    list: operation(
      "GET",
      "/extensions",
      "List extensions in the current business without SIP secrets.",
    )
      .input(empty)
      .output(z.array(extensionSchema).describe("Business extensions.")),
    create: operation(
      "POST",
      "/extensions",
      "Create an extension, optionally assigning a business user. Returns the SIP password exactly once. Runtime provisioning is asynchronous. Administrator only.",
      201,
    )
      .input(
        extensionSchema.pick({ number: true, displayName: true }).extend({
          assignedUserId: id
            .nullable()
            .optional()
            .describe("Optional business user assignment; at most one extension per user."),
        }),
      )
      .output(
        extensionSchema.extend({
          sipPassword: z
            .string()
            .describe("Generated SIP password. Save it now: it is not retrievable later."),
          realm: z.string().describe("Shared SIP domain and digest realm."),
          provisioningStatus: z
            .literal("pending")
            .describe("Check the runtime revision to observe activation."),
        }),
      ),
    update: operation(
      "PATCH",
      "/extensions/{id}",
      "Change extension display name, assignment, enabled state, or forwarding. Forward targets must exist in the business. Administrator only; changes reach telephony asynchronously.",
    )
      .input(
        extensionSchema
          .pick({ id: true })
          .extend({
            displayName: text.optional().describe("Replacement display name."),
            assignedUserId: id
              .nullable()
              .optional()
              .describe("New assigned business user, or null to unassign."),
            enabled: z.boolean().optional().describe("Whether the extension should be enabled."),
            forwardAlways: destination
              .nullable()
              .optional()
              .describe("New always-forward destination, or null to clear."),
            forwardBusy: destination
              .nullable()
              .optional()
              .describe("New busy-forward destination, or null to clear."),
            forwardNoAnswer: destination
              .nullable()
              .optional()
              .describe("New no-answer forward destination, or null to clear."),
          })
          .strict(),
      )
      .output(extensionSchema),
  },
  softphone: operation(
    "GET",
    "/me/softphone",
    "Get secret SIP authentication material for the current user's enabled assigned extension. Response must not be cached.",
  )
    .input(empty)
    .output(softphoneSchema),
};

export const telephonyApi = {
  runtime: {
    extension: operation(
      "GET",
      "/runtime/extensions/{id}",
      "Observe the revision applied to the local telephony directory. Returns 404 until first provisioning.",
    )
      .input(z.object({ id }))
      .output(extensionSchema.pick({ id: true, revision: true, enabled: true })),
  },
};

const decimalAmount = z.string().regex(/^\d+(\.\d+)?$/);

export const callVendor = z.enum(["us", "intl"]);

export const callLegSchema = z
  .object({
    source: z.enum(["freeswitch", "kamailio"]).describe("Accounting producer."),
    sourceLegId: z.string().min(1).max(200).describe("Stable producer-specific leg identity."),
    sessionId: id.describe("Correlation identifier joining all legs of a call."),
    businessId: id.describe("Business to which this leg is attributed."),
    direction: z
      .enum(["incoming", "outgoing", "internal"])
      .describe("Business-relative call direction."),
    caller: text.describe("Calling number or SIP user."),
    callee: text.describe("Called number or SIP user."),
    extensionId: id.nullable().describe("Related extension, if known."),
    did: z.string().nullable().describe("Related DID, if any."),
    external: z
      .boolean()
      .describe(
        "Whether this is a placed external leg, independently billable even for forwarding or ringing.",
      ),
    vendor: callVendor
      .nullable()
      .describe("PSTN vendor that carried the leg: us or intl; null when no vendor was used."),
    startedAt: z.iso.datetime().describe("Call-leg start time in UTC."),
    answeredAt: z.iso.datetime().nullable().describe("Answer time, or null if never answered."),
    endedAt: z.iso.datetime().describe("Call-leg end time in UTC."),
    answeredSeconds: z
      .int()
      .nonnegative()
      .describe("Actual answered seconds before customer billing increments."),
    outcome: z
      .enum(["answered", "busy", "no_answer", "failed", "blocked"])
      .describe("Call-leg outcome."),
  })
  .describe("Completed call leg; includes external B-legs rather than discarding them.");

export const centsAmount = decimalAmount.describe("Exact decimal amount of USD cents.");

export const callsApi = {
  calls: {
    list: operation(
      "GET",
      "/calls",
      "Search the business's completed call legs, newest first. Ingestion is asynchronous; unrated amounts are null, not zero.",
    )
      .input(
        z.object({
          limit: z.coerce
            .number()
            .int()
            .min(1)
            .max(100)
            .default(50)
            .describe("Page size, at most 100."),
          cursor: z
            .string()
            .max(500)
            .optional()
            .describe("Opaque continuation cursor from the previous page."),
          q: z
            .string()
            .max(100)
            .optional()
            .describe("Literal full or partial caller/callee number."),
          direction: callLegSchema.shape.direction.optional(),
          outcome: callLegSchema.shape.outcome.optional(),
          extensionId: id.optional().describe("Filter by extension identifier."),
          from: z.iso.datetime().optional().describe("Inclusive call start lower bound."),
          to: z.iso.datetime().optional().describe("Inclusive call start upper bound."),
        }),
      )
      .output(
        z.object({
          items: z
            .array(
              callLegSchema.extend({
                id,
                costCents: centsAmount
                  .nullable()
                  .describe(
                    'Vendor cost in USD cents as an exact decimal string (may be fractional, e.g. "0.508"), null while unrated.',
                  ),
                chargeCents: centsAmount
                  .nullable()
                  .describe(
                    'Customer charge in USD cents as an exact decimal string (may be fractional, e.g. "6.6"), null while unrated. Only invoice totals are rounded to whole cents.',
                  ),
              }),
            )
            .describe("Matching call legs."),
          nextCursor: z
            .string()
            .nullable()
            .describe("Next-page cursor, or null when no further results exist."),
        }),
      ),
  },
};

export const billingAccountSchema = z
  .object({
    businessId: id.describe("Business whose financial account this is."),
    status: z
      .enum(["pending", "active", "past_due"])
      .describe(
        "Financial status: pending until verified payment, active through the paid period and 24-hour grace, then past_due.",
      ),
    timezone: text.describe("Billing-period timezone copied at account provisioning."),
  })
  .describe("Billing account financial status. Calling enforcement is managed separately.");

export const usdAmount = decimalAmount.describe("Exact decimal amount of US dollars.");

export const catalogSchema = z
  .object({
    currency: z.literal("USD").describe("Currency of every price."),
    plan: z
      .object({
        price: usdAmount.describe("Base plan price per seven-day billing period."),
        includedExtensions: z.int().describe("Extensions included in the plan."),
        includedUsMinutes: z
          .int()
          .describe(
            "US minutes per billing period shared by the whole account; used before per-minute US charges.",
          ),
      })
      .describe("The base plan every account has."),
    extension: usdAmount.describe("Price of each additional extension per billing period."),
    phoneNumbers: z
      .object({
        local: usdAmount.describe("Local number price per billing period."),
        tollFree: usdAmount.describe("Toll-free number price per billing period."),
      })
      .describe("Phone number prices."),
    addOns: z
      .object({
        internationalCalling: usdAmount.describe(
          "International calling add-on price per billing period; without it, calls outside the US are blocked.",
        ),
        callRecording: usdAmount.describe("Call recording add-on price per billing period."),
      })
      .describe("Add-on prices."),
    usage: z
      .object({
        usPerMinute: usdAmount.describe(
          "Price per minute of US calls after the plan's included US minutes are used.",
        ),
        incomingTollFreePerMinute: usdAmount.describe(
          "Price per minute of answered incoming calls to a toll-free number.",
        ),
      })
      .describe(
        "Usage prices. Answered time is billed in 30/6 increments: at least 30 seconds, then per started 6 seconds.",
      ),
    destinations: z
      .array(
        z
          .object({
            prefix: z
              .string()
              .describe("E.164 digits without '+'; the longest matching prefix applies."),
            destination: text.describe("Destination name."),
            region: z
              .enum(["us", "international"])
              .describe(
                "us destinations use included US minutes; international ones (including non-US +1 countries and US territories) need the international calling add-on.",
              ),
            pricePerMinute: usdAmount.describe("Customer price per minute for this prefix."),
          })
          .describe("Per-minute price for a destination prefix."),
      )
      .describe(
        "Per-minute prices by destination prefix. Destinations not listed cannot be called.",
      ),
  })
  .describe(
    "Public price list. Recurring prices are per seven-day billing period starting at midnight on the signup weekday in the account time zone; items bought mid-period are prorated to the period end.",
  );

export const billingApi = {
  catalog: operation(
    "GET",
    "/billing/catalog",
    "Return the public price list: plan, extensions, phone numbers, add-ons, usage prices, and per-minute prices by destination prefix. No authentication required.",
  )
    .input(empty)
    .output(catalogSchema),
  account: operation(
    "GET",
    "/billing/account",
    "Return the caller's financial status without provisioning. Missing accounts are pending; paid accounts become past_due 24 elapsed hours after paid-through.",
  )
    .input(empty)
    .output(billingAccountSchema),
  setupIntents: {
    create: operation(
      "POST",
      "/billing/setup-intents",
      "Start or resume card onboarding. Administrator only. Confirm the returned clientSecret with Stripe.js confirmCardSetup, then call complete. Card details go directly to the gateway iframe. Replacement preserves the saved card until verified.",
    )
      .errors({
        SERVICE_UNAVAILABLE: { message: "Gateway state is uncertain; retry reconciliation later." },
      })
      .input(
        z
          .object({
            replace: z
              .boolean()
              .optional()
              .describe(
                "Request a new setup instead of resuming the current one; defaults to false.",
              ),
          })
          .strict(),
      )
      .output(
        z.object({
          setupIntentId: z.string().describe("Current SetupIntent identifier; pass to complete."),
          clientSecret: z
            .string()
            .describe("SetupIntent client_secret for Stripe.js. Sensitive: never log or persist."),
          publishableKey: z.string().describe("Public gateway key for constructing Stripe.js."),
        }),
      ),
    complete: operation(
      "POST",
      "/billing/setup-intents/{id}/complete",
      "Reconcile verified card setup and the prorated first payment. Administrator only. Stale or foreign setup IDs return current status only. Declines return new_card. Retry HTTP 503 later without assuming the charge failed; only server-verified settlement activates Billing.",
    )
      .errors({
        SERVICE_UNAVAILABLE: {
          message: "Payment state could not be established; retry reconciliation later.",
        },
      })
      .input(
        z.object({
          id: z
            .string()
            .min(1)
            .max(200)
            .describe("SetupIntent ID scoped to the authenticated business."),
        }),
      )
      .output(
        z.object({
          status: billingAccountSchema.shape.status,
          nextAction: z
            .discriminatedUnion("type", [
              z.object({
                type: z.literal("authenticate"),
                clientSecret: z
                  .string()
                  .describe(
                    "PaymentIntent client_secret for confirmCardPayment. Sensitive: never log or persist.",
                  ),
                paymentMethodId: z
                  .string()
                  .describe(
                    "Frozen payment_method to pass to confirmCardPayment; call complete again after authentication.",
                  ),
              }),
              z.object({
                type: z
                  .literal("new_card")
                  .describe("Prior payment was confirmed canceled; request a replacement setup."),
              }),
            ])
            .optional(),
        }),
      ),
  },
};

export const e164 = z
  .string()
  .regex(/^\+[1-9]\d{5,14}$/)
  .describe("The phone number in E.164 format, e.g. +16315550100.");

export const countryCode = z
  .string()
  .regex(/^[A-Z]{2}$/)
  .describe("ISO 3166-1 alpha-2 country code, e.g. US, CA or GB.");

export const numberKinds = ["local", "toll_free"] as const;
export const numberKind = z.enum(numberKinds).describe("Local or toll-free number.");

export const numberStatuses = ["active", "release_scheduled", "released"] as const;
export const numberStatus = z
  .enum(numberStatuses)
  .describe(
    "active: receiving calls; release_scheduled: released by the customer but still working until the paid billing period ends; released: returned to the provider (not listed).",
  );

export const phoneNumberSchema = z
  .object({
    id: id.describe("Phone number identifier."),
    number: e164,
    kind: numberKind,
    status: numberStatus,
    createdAt: z.iso.datetime().describe("When the number was bought, in UTC."),
  })
  .describe("A phone number owned by the business.");

export const availableNumberSchema = z
  .object({
    number: e164,
    kind: numberKind,
    country: countryCode,
    areaCode: z.string().describe("Area code or toll-free prefix, e.g. 631 or 800."),
    areaName: z.string().describe("Area name, e.g. Stony Brook, or Toll-free."),
  })
  .describe("A phone number that can be bought now. Prices are in GET /billing/catalog.");

export const numberSearchSchema = z.object({
  country: countryCode
    .default("US")
    .describe("ISO 3166-1 alpha-2 country code, e.g. US, CA or GB. Defaults to US."),
  kind: numberKind.default("local").describe("local or toll_free. Defaults to local."),
  areaCode: z
    .string()
    .regex(/^\d{1,5}$/)
    .optional()
    .describe("Area code (e.g. 631) or toll-free prefix (e.g. 800) to search within."),
  city: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .optional()
    .describe("Part of a city or region name, case-insensitive, e.g. york or Stony Brook."),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(50)
    .default(20)
    .describe("Maximum number of results, 1 to 50. Defaults to 20."),
});

export const provisioningApi = {
  numbers: {
    available: operation(
      "GET",
      "/numbers/available",
      "Search phone numbers that can be bought now from the DID provider, by country, local or toll-free, area code, and city or region. Numbers are not reserved: another buyer may take one before it is purchased. Development slice: purchase is not implemented yet.",
    )
      .input(numberSearchSchema)
      .output(
        z
          .object({ items: z.array(availableNumberSchema).describe("Numbers available to buy.") })
          .describe("Phone number search results; empty when nothing matches."),
      ),
    list: operation(
      "GET",
      "/numbers",
      "List the business's phone numbers that are active or scheduled for release, oldest first. Development slice: purchase, release, and routing are not implemented yet.",
    )
      .input(empty)
      .output(
        z
          .object({ items: z.array(phoneNumberSchema).describe("The business's phone numbers.") })
          .describe("Phone numbers of the business."),
      ),
  },
};

export const publicApi = {
  ...identityApi,
  ...operatorApi,
  ...pbxApi,
  ...telephonyApi,
  ...callsApi,
  ...billingApi,
  ...provisioningApi,
};
export type PublicApiOutputs = InferContractRouterOutputs<typeof publicApi>;

export const identityRpc = {
  introspect: oc.input(z.object({ token: z.string().min(1).max(100) })).output(actorSchema),
  user: oc.input(z.object({ id })).output(actorSchema),
  business: oc.input(z.object({ id })).output(
    z.object({
      timezone: text.describe("Immutable IANA business timezone; internal provisioning data only."),
    }),
  ),
};

export const billingRpc = {
  status: oc
    .input(z.object({ businessId: id }))
    .output(z.object({ status: billingAccountSchema.shape.status })),
};
