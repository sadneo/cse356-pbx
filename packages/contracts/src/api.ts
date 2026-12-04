import { oc, type InferContractRouterOutputs } from "@orpc/contract";
import { z } from "zod";

// Configure before schema construction, including when Vite hoists shared contract chunks.
if ("document" in globalThis) z.config({ jitless: true });

export const id = z.uuid().describe("Globally unique resource identifier.");
export const e164 = z
  .string()
  .regex(/^\+[1-9]\d{5,14}$/)
  .describe("The phone number in E.164 format, e.g. +16315550100.");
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
    readOnly: z
      .boolean()
      .describe(
        "Whether this is an operator's read-only view of the business. Changes return HTTP 403.",
      ),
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
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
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
    businesses: {
      list: operation(
        "GET",
        "/operator/businesses",
        "List every business, newest first. Search matches the business name or any user's email. Operator session required.",
      )
        .input(
          z
            .object({
              q: z
                .string()
                .trim()
                .max(200)
                .default("")
                .describe("Case-insensitive text in the business name or a user's email."),
              limit: z.coerce
                .number()
                .int()
                .min(1)
                .max(100)
                .default(20)
                .describe("Page size, from 1 to 100."),
              offset: z.coerce.number().int().min(0).default(0).describe("Rows to skip."),
            })
            .strict(),
        )
        .output(
          z.object({
            items: z.array(
              z
                .object({
                  id,
                  name: z.string().describe("Business display name."),
                  createdAt: z.iso.datetime().describe("When the business signed up, in UTC."),
                  adminEmail: z
                    .string()
                    .nullable()
                    .describe("Email of an enabled administrator, or null if none."),
                  users: z.int().nonnegative().describe("Enabled users in the business."),
                  openTickets: z.int().nonnegative().describe("Open support tickets."),
                  billingStatus: z
                    .enum(["pending", "active", "past_due"])
                    .nullable()
                    .describe("Billing account status, or null when Billing did not answer."),
                })
                .describe("Business summary."),
            ),
            total: z.int().nonnegative().describe("Businesses matching the search."),
          }),
        ),
      view: operation(
        "POST",
        "/operator/businesses/{id}/view",
        "Start a one-hour read-only view of the business as one of its administrators. Sets the customer session cookie; changes made with it return HTTP 403, and logging out ends the view. Operator session required.",
      )
        .input(z.object({ id }).strict())
        .output(
          z.object({
            token: z
              .string()
              .describe("Read-only session token; also set in the HttpOnly session cookie."),
          }),
        ),
    },
  },
};

const dialNumber = z
  .string()
  .regex(/^\d{2,8}$/)
  .describe("Internal number of an extension in the same business.");
const voicemailBox = z
  .string()
  .regex(/^vm:\d{2,8}$/)
  .describe("Voicemail box of the extension with this number, written vm:<number>.");
const destination = z
  .union([dialNumber, voicemailBox, id, e164])
  .describe(
    "Where the call goes: an extension number, an extension's voicemail box (vm:<number>), the id of a call feature in the same business, or an external phone number in E.164. Calls to external numbers are billed as outgoing calls.",
  );
// Only an IVR menu can replay itself.
const menuDestination = z
  .union([destination, z.literal("repeat").describe("Replay this menu.")])
  .describe(`${destination.description} An IVR menu also accepts repeat, which replays the menu.`);

const simultaneousNumbers = z
  .array(e164)
  .max(10)
  .refine((numbers) => new Set(numbers).size === numbers.length, "Numbers must be unique")
  .describe(
    "External phone numbers in E.164 that ring at the same time as the extension's devices; the first to answer takes the call. Each ringing number is billed as an outgoing call.",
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
    simultaneousNumbers,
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
  simultaneousNumbers: simultaneousNumbers.default([]),
  deleted: z.boolean().default(false).describe("Whether this snapshot removes the extension."),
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
      .max(20)
      .describe(
        "Members in ring order. A group without members goes straight to its no-answer destination.",
      ),
    timeoutSeconds: z
      .int()
      .min(5)
      .max(600)
      .nullable()
      .default(null)
      .describe(
        "How long the whole group rings before the no-answer destination, or null to ring every member for its full time.",
      ),
    noAnswerDestination: destination
      .nullable()
      .describe("Destination when no member answers, or null to hang up."),
  })
  .describe("Ring group settings.");

const ivrMenuConfig = z
  .object({
    kind: z.literal("ivr_menu").describe("IVR menu: routes the caller by keypad digit."),
    entries: z
      .record(z.string().regex(/^[0-9*#]$/), menuDestination)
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
    timeoutDestination: menuDestination
      .nullable()
      .describe("Destination when the caller never presses a digit, or null to hang up."),
    invalidDestination: menuDestination
      .nullable()
      .describe("Destination after repeated invalid digits, or null to hang up."),
    greetingAssetId: id
      .nullable()
      .default(null)
      .describe(
        "Uploaded greeting (audio asset id) played before collecting a digit; null plays a tone.",
      ),
  })
  .describe("IVR menu settings.");

export const weekdays = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
const clock = z
  .string()
  .regex(/^(?:[01]\d|2[0-3]):[0-5]\d$|^24:00$/)
  .describe("Time of day as HH:MM; 24:00 is the end of the day.");

const scheduleConfig = z
  .object({
    kind: z
      .literal("schedule")
      .describe("Business hours: routes by the time of the call in the business's time zone."),
    hours: z
      .array(
        z
          .object({
            day: z.enum(weekdays).describe("Weekday of this interval in the business time zone."),
            open: clock,
            close: clock,
          })
          .refine((interval) => interval.open < interval.close, "Opening must precede closing")
          .describe("One open interval on a weekday."),
      )
      .max(50)
      .describe("Weekly open intervals; any other time is closed."),
    openDestination: destination
      .nullable()
      .describe("Destination during open hours, or null to hang up."),
    closedDestination: destination
      .nullable()
      .describe("Destination outside open hours, or null to hang up."),
  })
  .describe("Business hours settings.");

export const callFeatureConfigSchema = z.discriminatedUnion("kind", [
  ringGroupConfig,
  ivrMenuConfig,
  scheduleConfig,
]);

const callFeatureFields = {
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
  .describe(
    "Ring group, IVR menu, or business hours, reached from phone numbers and other destinations by its id.",
  );

export const callFeatureSnapshotSchema = callFeatureSchema.extend({
  deleted: z.boolean().describe("Whether this snapshot removes the feature."),
});

export const numberRouteSchema = z
  .object({
    id: id.describe("Phone number identifier from Provisioning."),
    businessId: id.describe("Owning business identifier."),
    destination: destination
      .nullable()
      .describe("Where incoming calls to the number go, or null to reject them."),
    revision: z.int().positive().describe("Routing revision."),
  })
  .describe("Incoming call routing for one of the business's phone numbers.");

export const callerBlocklistSchema = z
  .object({
    businessId: id.describe("Owning business identifier."),
    numbers: z.array(e164).max(1000).describe("Callers whose incoming calls are rejected."),
    revision: z.int().nonnegative().describe("List revision; 0 before the first change."),
  })
  .describe("The business's blocked callers.");

export const pbxApi = {
  callerBlocklist: {
    get: operation("GET", "/caller-blocklist", "Get the business's blocked callers.")
      .input(empty)
      .output(callerBlocklistSchema),
    update: operation(
      "PATCH",
      "/caller-blocklist",
      "Replace the business's blocked callers. Incoming calls from these numbers are rejected and recorded as blocked. Administrator only; changes reach telephony asynchronously.",
    )
      .input(callerBlocklistSchema.pick({ numbers: true }).strict())
      .output(callerBlocklistSchema),
  },
  numberRoutes: {
    list: operation(
      "GET",
      "/number-routes",
      "List incoming call routing for the business's phone numbers. Numbers without an entry reject calls.",
    )
      .input(empty)
      .output(z.array(numberRouteSchema).describe("Business number routes.")),
    set: operation(
      "PATCH",
      "/number-routes/{id}",
      "Route incoming calls to one of the business's phone numbers. The destination must exist. Administrator only; changes reach telephony asynchronously.",
    )
      .input(numberRouteSchema.pick({ id: true, destination: true }).strict())
      .output(numberRouteSchema),
  },
  callFeatures: {
    list: operation(
      "GET",
      "/call-features",
      "List the business's ring groups, IVR menus, and business hours.",
    )
      .input(empty)
      .output(z.array(callFeatureSchema).describe("Business call features.")),
    create: operation(
      "POST",
      "/call-features",
      "Create a ring group, IVR menu, or business hours. Every destination must exist. Administrator only; changes reach telephony asynchronously.",
      201,
    )
      .input(z.object(callFeatureFields).strict())
      .output(callFeatureSchema),
    update: operation(
      "PATCH",
      "/call-features/{id}",
      "Replace a call feature's name and settings. Administrator only.",
    )
      .input(z.object({ id, ...callFeatureFields }).strict())
      .output(callFeatureSchema),
    delete: operation(
      "DELETE",
      "/call-features/{id}",
      "Delete a call feature. Forwarding to it is cleared, other features drop it (a digit or ring group member is removed; an action hangs up), and phone numbers routed to it reject calls. Administrator only.",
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
      "Create an extension within the business's purchased capacity, optionally assigning a business user. Disabled extensions count toward capacity; deleted ones do not. Returns 409 when the limit is reached. Returns the SIP password exactly once. Runtime provisioning is asynchronous. Administrator only.",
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
      "Change extension display name, assignment, enabled state, forwarding, or simultaneously ringing external numbers. Forward targets must exist in the business. Administrator only; changes reach telephony asynchronously.",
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
            simultaneousNumbers: simultaneousNumbers
              .optional()
              .describe("Replacement list of external numbers that ring with the extension."),
          })
          .strict(),
      )
      .output(extensionSchema),
    delete: operation(
      "DELETE",
      "/extensions/{id}",
      "Delete an extension: its devices stop registering and calling, and it no longer counts toward extension capacity. Purchased capacity keeps renewing until its subscription stops renewal. Voicemail messages stay in the disabled mailbox. Routes to the extension's number or voicemail box are cleared: forwarding to it is removed, call features drop it (a digit or ring group member is removed; an action hangs up), and phone numbers routed to it reject calls. Administrator only.",
    )
      .input(z.object({ id }).strict())
      .output(ok),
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
    caller: text.describe(
      "Calling party: E.164 with a leading + (e.g. +16315550100) for an external party, or the business-local extension number (e.g. 101) for an extension.",
    ),
    callee: text.describe(
      "Called party: E.164 with a leading + (e.g. +16315550100) for an external party, or the business-local extension number (e.g. 101) for an extension.",
    ),
    extensionId: id
      .nullable()
      .describe(
        "The extension this leg rang, otherwise the calling or answering extension. An incoming leg no phone answered names the last extension or voicemail box it was routed to.",
      ),
    extensionIds: z
      .array(id)
      // 20 route hops, a final rejected target, and calling/rung/answering extensions.
      .max(24)
      .default([])
      .describe(
        "Every extension on this leg: the calling extension, the extension it rang, the extension that answered it, and each extension or voicemail box it was routed to. Searching by extension matches any of them.",
      ),
    did: z
      .string()
      .nullable()
      .describe(
        "The business's phone number in E.164 with a leading + (e.g. +16315550100): the number dialed for incoming legs, the caller ID shown for outgoing legs, or null for internal legs.",
      ),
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
      .describe(
        "Call-leg outcome. A leg that rang until the caller hung up or another phone answered is no_answer.",
      ),
  })
  .describe("Completed call leg; includes external B-legs rather than discarding them.");

export const centsAmount = decimalAmount.describe("Exact decimal amount of USD cents.");
const signedCentsAmount = z
  .string()
  .regex(/^-?\d+(\.\d+)?$/)
  .describe("Exact decimal amount of USD cents; may be negative.");

export const callLegItemSchema = callLegSchema.extend({
  id,
  billableSeconds: z
    .int()
    .nonnegative()
    .describe(
      "Answered time after 30/6 rounding: 0 if unanswered, at least 30, then whole 6-second increments. The charge also depends on the rate and included minutes.",
    ),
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
});

export const recordingSchema = z.object({
  id,
  sessionId: id.describe("Call session correlation identifier."),
  sourceLegId: z.string().nullable().describe("Producer leg identity, if supplied."),
  startedAt: z.iso.datetime().describe("Recording start time in UTC."),
  durationMs: z.int().nonnegative().describe("Audio duration in milliseconds."),
  byteSize: z.int().nonnegative().describe("WAV file size in bytes."),
});
export const internalRecordingInput = z
  .object({
    businessId: id,
    sessionId: id,
    producerRecordingId: z.string().min(1).max(200),
    startedAt: z.iso.datetime(),
    source: callLegSchema.shape.source.optional(),
    sourceLegId: z.string().min(1).max(200).optional(),
  })
  .strict()
  .refine((v) => (v.source === undefined) === (v.sourceLegId === undefined));

export const callSessionSchema = z.object({
  id: id.describe("Call session correlation identifier."),
  startedAt: z.iso.datetime().describe("Earliest leg start time in UTC."),
  endedAt: z.iso.datetime().describe("Latest leg end time in UTC."),
  legs: z.array(callLegItemSchema).describe("Session legs ordered by start time and identifier."),
  recordings: z
    .array(recordingSchema)
    .describe("Live session recordings for administrators; empty for members."),
});

export const mediaPageInput = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50).describe("Page size, at most 100."),
  cursor: z
    .string()
    .max(500)
    .optional()
    .describe("Opaque continuation cursor from the previous page."),
});
export const mediaCursorInput = z.tuple([z.iso.datetime({ offset: true }), id]);
const nextMediaCursor = z.string().nullable().describe("Next-page cursor, or null at the end.");
const wavFile = z.file().mime("audio/wav").describe("16-bit PCM mono, 8 kHz WAV audio.");
export const voicemailFolder = z
  .enum(["new", "saved"])
  .describe("Message folder, independently of heard state.");
export const voicemailPatchInput = z
  .object({
    folder: voicemailFolder.optional(),
    heard: z.boolean().optional().describe("Whether the message has been heard."),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0);
export const internalBusinessInput = z.object({ businessId: id }).strict();
export const internalMailboxListInput = mediaPageInput
  .extend({ businessId: id, folder: voicemailFolder.default("new") })
  .strict();
export const internalVoicemailInput = z
  .object({
    businessId: id,
    mailboxId: id,
    producerMessageId: z.string().min(1).max(200),
    caller: z.string().min(1).max(200),
    receivedAt: z.iso.datetime(),
    sessionId: id.optional(),
  })
  .strict();
export const voicemailMessageSchema = z.object({
  id,
  caller: callLegSchema.shape.caller,
  sessionId: id.nullable().describe("Related call session, if known."),
  receivedAt: z.iso.datetime().describe("Deposit time in UTC."),
  folder: voicemailFolder,
  heard: z.boolean().describe("Whether the message has been heard."),
  durationMs: z.int().nonnegative().describe("Audio duration in milliseconds."),
});
const mailboxSchema = z.object({
  id: id.describe("Mailbox identifier; the same as its extension's identifier."),
  extensionNumber: z.string().describe("Mailbox extension number."),
  displayName: z.string().describe("Mailbox display name."),
  greetingAssetId: id
    .nullable()
    .describe("Assigned greeting asset, or null for the default prompt."),
  newCount: z.int().nonnegative().describe("Messages in the new folder, including heard messages."),
  savedCount: z.int().nonnegative().describe("Messages in the saved folder."),
});
export const audioAssetSchema = z.object({
  id,
  name: z.string().nullable().describe("Greeting name, if supplied."),
  byteSize: z.int().nonnegative().describe("WAV file size in bytes."),
  durationMs: z.int().nonnegative().describe("Audio duration in milliseconds."),
  sha256: z.string().describe("SHA-256 digest of the completed WAV."),
  createdAt: z.iso.datetime().describe("Upload time in UTC."),
  createdByUserId: id.nullable().describe("Uploading user, or null for a producer."),
});

export const callsApi = {
  mailboxes: {
    list: operation(
      "GET",
      "/mailboxes",
      "List accessible voicemail mailboxes and folder counts; administrators see all business mailboxes. Each extension has one mailbox whose id is the extension id.",
    )
      .input(empty)
      .output(z.array(mailboxSchema)),
    update: operation(
      "PATCH",
      "/mailboxes/{id}",
      "Assign a ready business greeting to an accessible mailbox, or clear it for the default prompt.",
    )
      .input(
        z.object({
          id,
          greetingAssetId: id
            .nullable()
            .describe("Ready greeting asset, or null for the default prompt."),
        }),
      )
      .output(ok),
    messages: operation(
      "GET",
      "/mailboxes/{id}/messages",
      "List an extension's voicemail messages, newest first, independently of heard state. The mailbox id is the extension id.",
    )
      .input(mediaPageInput.extend({ id, folder: voicemailFolder.default("new") }))
      .output(
        z.object({
          items: z.array(voicemailMessageSchema).describe("Messages in the requested folder."),
          nextCursor: nextMediaCursor,
        }),
      ),
  },
  voicemailMessages: {
    content: operation(
      "GET",
      "/voicemail-messages/{id}/content",
      "Play an accessible voicemail as 16-bit PCM mono, 8 kHz WAV; deleted messages return 404. Playing does not change `heard`; mark a message heard with `PATCH /voicemail-messages/{id}`.",
    )
      .input(z.object({ id }))
      .output(wavFile),
    update: operation(
      "PATCH",
      "/voicemail-messages/{id}",
      "Change an accessible voicemail folder or heard state independently.",
    )
      .input(voicemailPatchInput.safeExtend({ id }))
      .output(voicemailMessageSchema),
    delete: operation(
      "DELETE",
      "/voicemail-messages/{id}",
      "Permanently delete an accessible voicemail and its audio.",
    )
      .input(z.object({ id }))
      .output(ok),
  },
  recordings: {
    list: operation(
      "GET",
      "/recordings",
      "List business recordings as an administrator, newest first. Only recordings whose audio is ready to play are listed.",
    )
      .input(
        mediaPageInput.extend({ sessionId: id.optional().describe("Filter by call session.") }),
      )
      .output(
        z.object({
          items: z.array(recordingSchema).describe("Recordings ready to play."),
          nextCursor: nextMediaCursor,
        }),
      ),
    content: operation(
      "GET",
      "/recordings/{id}/content",
      "Play a recording as an administrator; 16-bit PCM mono, 8 kHz WAV.",
    )
      .input(z.object({ id }))
      .output(wavFile),
    delete: operation(
      "DELETE",
      "/recordings/{id}",
      "Delete a recording as an administrator, retaining its producer identity.",
    )
      .input(z.object({ id }))
      .output(ok),
  },
  audioAssets: {
    upload: operation(
      "POST",
      "/audio-assets",
      "Upload a greeting as 16-bit PCM mono, 8 kHz WAV (at most 10 MiB).",
      201,
    )
      .route({ inputStructure: "detailed" })
      .input(
        z.object({
          query: z.object({
            name: z.string().min(1).max(200).optional().describe("Optional greeting name."),
          }),
          body: z.file().mime("audio/wav").describe("Completed 16-bit PCM mono, 8 kHz WAV."),
        }),
      )
      .output(z.object({ id })),
    list: operation("GET", "/audio-assets", "List ready business greetings, newest first.")
      .input(mediaPageInput)
      .output(
        z.object({
          items: z.array(audioAssetSchema).describe("Ready greeting assets."),
          nextCursor: nextMediaCursor,
        }),
      ),
    get: operation("GET", "/audio-assets/{id}", "Read metadata for a ready greeting.")
      .input(z.object({ id }))
      .output(audioAssetSchema),
    content: operation(
      "GET",
      "/audio-assets/{id}/content",
      "Play a greeting as 16-bit PCM mono, 8 kHz WAV; returns full content.",
    )
      .input(z.object({ id }))
      .output(wavFile),
    delete: operation(
      "DELETE",
      "/audio-assets/{id}",
      "Delete a greeting as its uploader or an administrator; referenced greetings return 409.",
    )
      .input(z.object({ id }))
      .output(ok),
  },
  calls: {
    get: operation("GET", "/calls/{sessionId}", "Read a business call session and its legs.")
      .input(z.object({ sessionId: id.describe("Call session correlation identifier.") }))
      .output(callSessionSchema),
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
          extensionId: id
            .optional()
            .describe("Filter by an extension that called, was rung, or answered."),
          from: z.iso.datetime().optional().describe("Inclusive call start lower bound."),
          to: z.iso.datetime().optional().describe("Inclusive call start upper bound."),
        }),
      )
      .output(
        z.object({
          items: z.array(callLegItemSchema).describe("Matching call legs."),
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
    creditBalanceCents: signedCentsAmount.describe(
      "Prepaid usage credit in USD cents: paid top-ups minus usage deducted as calls end. Negative while usage exceeds paid credit; calls are not refused for it. Always 0 while the price list invoices usage after each period.",
    ),
  })
  .describe("Billing account financial status. Calling enforcement is managed separately.");

export const callAuthorizationSchema = z
  .object({
    businessId: id.describe("Business from trusted routing context."),
    external: z
      .boolean()
      .describe("True for every new placed external leg, including forwarded or transferred legs."),
    international: z
      .boolean()
      .default(false)
      .describe("True when the leg's destination needs the international calling add-on."),
  })
  .strict()
  .describe("Internal call authorization input; requires the internal service token.");

export const usdAmount = decimalAmount.describe("Exact decimal amount of US dollars.");
const usd = (description: string) =>
  usdAmount.describe(`${description} US dollars as a decimal string, e.g. "8.99".`);

const baseCatalogSchema = z
  .object({
    currency: z.literal("USD").describe("Currency of every price."),
    plan: z
      .object({
        price: usd("Base plan price per seven-day billing period."),
        includedExtensions: z.int().describe("Extensions included in the plan."),
        includedUsMinutes: z
          .int()
          .describe(
            "US minutes per billing period shared by the whole account; used before per-minute US charges.",
          ),
      })
      .describe("The base plan every account has."),
    extension: usd("Price of each additional extension per billing period."),
    phoneNumbers: z
      .object({
        local: usd("Local number price per billing period."),
        tollFree: usd("Toll-free number price per billing period."),
      })
      .describe("Phone number prices."),
    addOns: z
      .object({
        internationalCalling: usd(
          "International calling add-on price per billing period; without it, calls outside the US are blocked.",
        ),
        callRecording: usd("Call recording add-on price per billing period."),
      })
      .describe("Add-on prices."),
    usage: z
      .object({
        incomingTollFreePerMinute: usd(
          "Price per minute of answered incoming calls to a toll-free number.",
        ),
      })
      .describe(
        "Usage prices. Answered time is billed in 30/6 increments: at least 30 seconds, then per started 6 seconds.",
      ),
    prepaid: z
      .object({
        topUpPer10Extensions: usd(
          "Prepaid usage credit sold per 10 extensions. An account's top-up is this amount times its extensions divided by 10, rounded up, and at least this amount once.",
        ),
        topUpBelow: usd(
          "The account's top-up is charged automatically when its credit balance drops below this amount; at most one top-up is outstanding at a time.",
        ),
      })
      .nullable()
      .describe(
        "Usage billing model for every account. When set, usage is prepaid: the top-up is charged at signup and whenever the balance drops below topUpBelow, calls are deducted from the credit balance as they end, and unused credit carries over. When null, usage is invoiced after each billing period.",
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
            pricePerMinute: usd(
              "Customer price per minute for this prefix; US prefixes charge it after the plan's included US minutes are used.",
            ),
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

const editablePrice = z
  .string()
  .regex(/^\d{1,4}(\.\d{1,4})?$/)
  .describe("US dollars as a decimal string with at most four decimal places.");

export const saleWindowsSchema = z
  .array(
    z
      .object({
        days: z.array(z.int().min(1).max(7)).min(1).max(7),
        start: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
        end: z.string().regex(/^(?:(?:[01]\d|2[0-3]):[0-5]\d|24:00)$/),
      })
      .strict()
      .refine((window) => window.start < window.end, {
        message: "End must be later than start; split overnight sales into two windows",
      }),
  )
  .max(28);
export type SaleWindows = z.infer<typeof saleWindowsSchema>;

/** A scheduled sale: inside a window every price except prepaid top-ups is multiplied. */
export const flashSaleConfigSchema = z
  .object({
    enabled: z.boolean(),
    multiplier: editablePrice
      .refine((value) => Number(value) <= 1, "The multiplier must be at most 1")
      .describe('Factor applied to sale prices, e.g. "0" for free or "0.5" for half price.'),
    windows: saleWindowsSchema.describe(
      "Weekly sale windows; weekdays are Monday=1 through Sunday=7, in New York time.",
    ),
  })
  .strict();
export type FlashSaleConfig = z.infer<typeof flashSaleConfigSchema>;

/** Every price an operator can set; the newest saved list is live. */
export const priceListSchema = z
  .object({
    plan: z
      .object({
        price: editablePrice,
        includedExtensions: z.int().min(1).max(1000),
        includedUsMinutes: z.int().min(0).max(100_000),
      })
      .strict(),
    extension: editablePrice,
    localNumber: editablePrice,
    tollFreeNumber: editablePrice,
    internationalCalling: editablePrice,
    callRecording: editablePrice,
    usage: z
      .object({
        usMultiplier: editablePrice,
        tollFreeInPerMinute: editablePrice,
        intlMultiplier: editablePrice,
        intlMinimumPerMinute: editablePrice,
      })
      .strict(),
    /** Present when usage is prepaid; absent when usage is invoiced after each period. */
    prepaid: z
      .object({ topUpPer10Extensions: editablePrice, topUpBelow: editablePrice })
      .strict()
      .optional(),
    flashSale: flashSaleConfigSchema.optional(),
  })
  .strict();
export type PriceList = z.infer<typeof priceListSchema>;

const flashSaleSchema = flashSaleConfigSchema.extend({
  active: z.boolean(),
  timezone: z.literal("America/New_York"),
  nextChangeAt: z.iso.datetime().nullable(),
});

export const catalogSchema = baseCatalogSchema.extend({
  flashSale: flashSaleSchema
    .extend({ regularPrices: priceListSchema })
    .optional()
    .describe(
      "Scheduled discount. While active, the catalog's prices are already multiplied: purchases pay them for their first period and renew at regularPrices, and calls starting in a sale window are rated at them.",
    ),
});

const priceListView = z.object({
  version: z.int(),
  updatedAt: z.iso.datetime(),
  prices: priceListSchema,
  effectivePrices: priceListSchema,
  flashSale: flashSaleSchema,
  /**
   * Lowest price per item that does not lose money; the plan's is usPerMinute, the highest US
   * vendor rate, x its minutes.
   */
  costs: z.object({
    extension: usdAmount,
    localNumber: usdAmount,
    tollFreeNumber: usdAmount,
    internationalCalling: usdAmount,
    callRecording: usdAmount,
    usPerMinute: usdAmount,
    tollFreeInPerMinute: usdAmount,
    usMultiplier: usdAmount,
    intlMultiplier: usdAmount,
  }),
});

const competitorPrice = usdAmount.nullable();
export const competitorPricesSchema = z.object({
  plan: z.object({
    price: competitorPrice,
    includedExtensions: z.int().nullable(),
    includedUsMinutes: z.int().nullable(),
  }),
  extension: competitorPrice,
  localNumber: competitorPrice,
  tollFreeNumber: competitorPrice,
  internationalCalling: competitorPrice,
  callRecording: competitorPrice,
  usPerMinute: competitorPrice,
  tollFreeInPerMinute: competitorPrice,
});
export type CompetitorPrices = z.infer<typeof competitorPricesSchema>;

// Operator-only console endpoints; apps/web/src/main.ts leaves them out of /openapi.json.
export const operatorBillingApi = {
  operatorBilling: {
    prices: {
      get: operation("GET", "/operator/billing/prices", "Read the live price list.")
        .input(empty)
        .output(priceListView),
      update: operation(
        "PUT",
        "/operator/billing/prices",
        "Save a new live price list. Fails with 409 when expectedVersion is not the live version.",
      )
        .input(
          z
            .object({
              expectedVersion: z.int().min(1),
              prices: priceListSchema,
            })
            .strict(),
        )
        .output(priceListView),
    },
    forecast: operation(
      "GET",
      "/operator/billing/forecast",
      "Scheduled recurring charges and known unbilled balances, assuming future renewals are paid. Excludes future usage and provider costs.",
    )
      .input(z.object({ days: z.coerce.number().int().min(1).max(28).default(14) }))
      .output(
        z.object({
          asOf: z.iso.datetime(),
          timezone: z.literal("America/New_York"),
          outstandingCents: centsAmount.describe(
            "Open invoice balances, excluding collection-blocked invoices. Kept separate from scheduled new charges.",
          ),
          days: z.array(
            z.object({
              date: z.iso.date(),
              recurringCents: centsAmount,
              knownUsageCents: centsAmount,
              deferredCents: centsAmount,
              expectedChargeCents: centsAmount.describe(
                "Whole cents collectible on this day, accounting for the gateway minimum and carried balances.",
              ),
            }),
          ),
        }),
      ),
    competitors: operation(
      "GET",
      "/operator/billing/competitors",
      "Fetch other groups' public prices now.",
    )
      .input(empty)
      .output(
        z.object({
          groups: z.array(
            z.object({
              group: z.string(),
              url: z.string(),
              fetchedAt: z.iso.datetime(),
              prices: competitorPricesSchema.nullable(),
              error: z.string().nullable(),
            }),
          ),
        }),
      ),
  },
};

export const invoiceStatuses = ["open", "deferred", "paid", "carried_forward", "void"] as const;
export const paymentStatuses = ["pending", "requires_action", "succeeded", "failed"] as const;
export const invoiceSchema = z
  .object({
    id: id.describe("Invoice identifier."),
    status: z
      .enum(invoiceStatuses)
      .describe(
        "Deferred balances move to the next invoice; carried_forward invoices are payable there.",
      ),
    exactAmountCents: centsAmount.describe("Sum of exact item amounts before rounding."),
    amountCents: centsAmount.describe(
      "Total payable cents, rounded down once at invoice finalization.",
    ),
    periodStart: z.iso.datetime().describe("Inclusive start of the billing period."),
    periodEnd: z.iso.datetime().describe("Exclusive end of the billing period."),
    issuedAt: z.iso.datetime().describe("Invoice finalization time."),
    paidAt: z.iso.datetime().nullable().describe("Payment completion time."),
    carriedToInvoiceId: id.nullable().describe("Invoice receiving this deferred balance."),
    creditCents: centsAmount.describe(
      "Prepaid usage credit this invoice charges for; added to the credit balance when it is paid.",
    ),
    usageDeductedCents: centsAmount.describe(
      "Usage itemized on this invoice that was deducted from prepaid credit instead of charged.",
    ),
  })
  .describe("An immutable finalized invoice and its collection state.");
const invoiceItemSchema = z
  .object({
    description: text.describe("What this invoice item charges for."),
    amountCents: centsAmount.describe("Exact item amount in cents; may contain fractional cents."),
    sourceRef: text.nullable().describe("Originating purchase or call reference."),
    sourceInvoiceId: id.nullable().describe("Original invoice for a carried balance."),
  })
  .describe("A fixed invoice line item.");
/** Charges returned with an invoice; usage invoices itemize every call, so the rest are paged. */
export const invoiceItemsFirstPage = 100;
export const invoiceItemCursor = z.int().min(0);
const paymentAuthentication = z
  .object({
    type: z
      .literal("authenticate")
      .describe("The card needs customer authentication (3-D Secure) before the payment finishes."),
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
  })
  .describe("Card authentication the customer must complete with Stripe.js.");

export const invoiceDetailSchema = z
  .object({
    invoice: invoiceSchema,
    items: z
      .array(invoiceItemSchema)
      .describe(
        `The first ${invoiceItemsFirstPage} charges in invoice order, including any carried balances. Read the rest from GET /billing/invoices/{id}/items with nextItemsCursor.`,
      ),
    nextItemsCursor: z
      .string()
      .nullable()
      .describe(
        "Cursor for GET /billing/invoices/{id}/items that continues after items, or null when items holds every charge.",
      ),
    attempts: z
      .array(
        z
          .object({
            id: id.describe("Collection attempt identifier."),
            amountCents: centsAmount.describe("Fixed amount requested by this payment attempt."),
            status: z
              .enum(paymentStatuses)
              .describe("Pending results are reconciled before another attempt is created."),
            createdAt: z.iso.datetime().describe("Attempt creation time."),
            finishedAt: z.iso
              .datetime()
              .nullable()
              .describe("Time the attempt succeeded or definitively failed."),
          })
          .describe("A payment attempt; contains no card credentials."),
      )
      .describe("Payment attempts, newest first."),
  })
  .describe("Invoice details and payment progress.");
const invoiceCollectionSchema = invoiceDetailSchema
  .extend({
    nextAction: paymentAuthentication
      .extend({
        publishableKey: z.string().describe("Public gateway key for constructing Stripe.js."),
      })
      .optional()
      .describe(
        "Present when the card needs authentication: confirm clientSecret with Stripe.js confirmCardPayment, then repeat the request. Absent otherwise.",
      ),
  })
  .describe("Invoice details, payment progress, and any card authentication still needed.");
export const createInvoiceSchema = z.object({
  kind: z.enum(["purchase", "renewal"]).optional(),
  periodStart: z.iso.datetime().optional(),
  periodEnd: z.iso.datetime().optional(),
  businessId: id.describe("Business to invoice."),
  requestId: id.describe("Stable invoice ID; retries must use identical input."),
  items: z
    .array(
      z.object({
        description: text.describe("Customer-facing charge description."),
        amountCents: centsAmount.max(100).describe("Exact charge in USD cents."),
        sourceRef: text.nullable().default(null).describe("Purchase or call reference."),
      }),
    )
    .min(1)
    .max(1000)
    .describe("Trusted, server-calculated charges; public clients cannot specify these."),
});
export type CreateInvoiceInput = z.infer<typeof createInvoiceSchema>;
export const publicSubscriptionProducts = [
  "plan",
  "extension",
  "international_calling",
  "call_recording",
] as const;
export const numberSubscriptionProducts = ["local_number", "toll_free_number"] as const;
export const subscriptionProducts = [
  ...publicSubscriptionProducts,
  ...numberSubscriptionProducts,
] as const;
export type SubscriptionProduct = (typeof subscriptionProducts)[number];
const purchaseFields = {
  requestId: id.describe("Stable purchase ID. Reuse the same ID and input to retry a purchase."),
  quantity: z
    .int()
    .min(1)
    .max(1000)
    .default(1)
    .describe("Units to buy; only additional extensions allow more than one."),
};
const singleUnit = (input: { product: string; quantity: number }) =>
  input.product === "extension" || input.quantity === 1;
export const purchaseSubscriptionSchema = z
  .object({
    ...purchaseFields,
    businessId: id.describe("Business making the purchase."),
    product: z.enum(subscriptionProducts).describe("Recurring product to buy."),
    resourceRef: text
      .nullable()
      .default(null)
      .describe("Provider-owned number reference, required for number purchases."),
  })
  .refine(singleUnit, "Only extensions allow multiple units")
  .refine(
    (input) =>
      !numberSubscriptionProducts.some((product) => product === input.product) ||
      input.resourceRef !== null,
    "Number purchases require a resource reference",
  );
export type PurchaseSubscriptionInput = z.infer<typeof purchaseSubscriptionSchema>;
const publicPurchaseSubscriptionSchema = z
  .object({
    ...purchaseFields,
    product: z
      .enum(publicSubscriptionProducts)
      .describe(
        "Plan, extension capacity, or calling/recording add-on; numbers are purchased through provisioning.",
      ),
  })
  .refine(singleUnit, "Only extensions allow multiple units");
export const subscriptionSchema = z
  .object({
    id: id.describe("Subscription item and original purchase identifier."),
    product: z.enum(subscriptionProducts).describe("Purchased recurring product."),
    quantity: z.int().positive().describe("Purchased units."),
    unitPrice: usd("Price per unit per seven-day period, fixed at purchase."),
    resourceRef: text.describe("Referenced number, purchase ID, or singleton product."),
    status: z
      .enum(["pending_payment", "active", "cancel_scheduled", "ended"])
      .describe("Derived from invoice collection and the coverage period."),
    invoiceId: id.describe("Invoice for the subscription's current coverage period."),
    invoiceStatus: z
      .enum(invoiceStatuses)
      .describe(
        "Deferred or carried balances represent explicitly granted credit, not card payment.",
      ),
    effectiveAt: z.iso.datetime().describe("Server-recorded purchase time used for proration."),
    periodStart: z.iso
      .datetime()
      .describe("Account-local midnight beginning the seven-day period."),
    periodEnd: z.iso.datetime().describe("Coverage ends here unless successfully renewed."),
    renew: z
      .boolean()
      .describe(
        "This item's renewal preference; non-plan items renew only while the base plan also renews.",
      ),
    includedExtensions: z
      .int()
      .nullable()
      .describe("Base plan's included extensions, or null for other products."),
    includedUsMinutes: z
      .int()
      .nullable()
      .describe("Base plan's included US minutes, or null for other products."),
  })
  .describe("A recurring item. Operational number activation is owned by provisioning.");
export type SubscriptionView = z.infer<typeof subscriptionSchema>;
const subscriptionPurchaseResult = z
  .object({ subscription: subscriptionSchema, billing: invoiceDetailSchema })
  .describe("Purchase state and its invoice; check invoice status before fulfilling a purchase.");

export const pbxRpc = {
  departureStatus: oc
    .input(z.object({ businessId: id }))
    .output(z.object({ departed: z.boolean(), extensions: z.int().nonnegative() })),
};

export const billingRpc = {
  entitlements: oc.input(z.object({ businessId: id })).output(
    z.object({
      extensionLimit: z.int().nonnegative().describe("Included and purchased extension capacity."),
      internationalCalling: z
        .boolean()
        .describe("Whether current coverage includes international calling."),
      callRecording: z.boolean().describe("Whether current coverage includes call recording."),
    }),
  ),
  status: oc
    .input(z.object({ businessId: id }))
    .output(billingAccountSchema.pick({ status: true })),
  activateNumberSubscription: oc
    .input(z.object({ businessId: id, subscriptionId: id, number: e164 }))
    .output(subscriptionSchema),
  numberSubscription: oc
    .input(z.object({ businessId: id, subscriptionId: id }))
    .output(subscriptionSchema),
  checkPurchase: oc
    .input(purchaseSubscriptionSchema)
    .output(z.object({}).describe("The purchase would be accepted now; errors match purchase.")),
  updateSubscriptionRenewal: oc
    .input(z.object({ businessId: id, subscriptionId: id, renew: z.boolean() }))
    .output(subscriptionSchema),
  purchaseSubscription: oc.input(purchaseSubscriptionSchema).output(subscriptionPurchaseResult),
  createInvoice: oc.input(createInvoiceSchema).output(invoiceDetailSchema),
  collectInvoice: oc.input(z.object({ businessId: id, invoiceId: id })).output(invoiceDetailSchema),
};

export const billingApi = {
  usage: {
    summary: operation(
      "GET",
      "/billing/usage",
      "Read current-period usage and the account's shared included US seconds. Administrator only.",
    )
      .input(empty)
      .output(
        z
          .object({
            periodStart: z.iso.datetime().describe("Inclusive account-local billing period start."),
            periodEnd: z.iso.datetime().describe("Exclusive billing period end."),
            includedSeconds: z
              .int()
              .nonnegative()
              .describe("Included US seconds granted in this period."),
            usedSeconds: z
              .int()
              .nonnegative()
              .describe("Shared included US seconds consumed by rated legs."),
            remainingSeconds: z
              .int()
              .nonnegative()
              .describe("Shared included US seconds remaining."),
            chargeCents: centsAmount.describe("Exact rated usage charge before invoice rounding."),
            pendingLegs: z
              .int()
              .nonnegative()
              .describe("Current-period call legs still awaiting rating."),
            reviewLegs: z
              .int()
              .nonnegative()
              .describe("Current-period call legs requiring accounting review."),
          })
          .describe("Current-period rated usage; pending accounting is excluded."),
      ),
    legs: operation(
      "GET",
      "/billing/usage/legs",
      "List rated billable call legs and included time used. Administrator only.",
    )
      .input(
        z.object({
          limit: z.coerce.number().int().min(1).max(100).default(50).describe("Page size."),
          offset: z.coerce.number().int().nonnegative().default(0).describe("Page offset."),
        }),
      )
      .output(
        z
          .object({
            items: z
              .array(
                z
                  .object({
                    id: id.describe("Rated usage identifier."),
                    sessionId: id.describe("Call session identifier."),
                    sourceLegId: text.describe("Accounting producer's leg identifier."),
                    callee: text.describe("Called number or SIP user."),
                    endedAt: z.iso
                      .datetime()
                      .describe("Call completion time assigning its billing period."),
                    kind: z
                      .enum(["free", "us", "intl", "toll_free_in"])
                      .describe("Usage rating category."),
                    billableSeconds: z
                      .int()
                      .nonnegative()
                      .describe("Answered time in 30/6 billing increments."),
                    includedSeconds: z
                      .int()
                      .nonnegative()
                      .describe("Shared US seconds applied to this leg."),
                    chargedSeconds: z
                      .int()
                      .nonnegative()
                      .describe("Seconds charged at the per-minute price."),
                    chargeCents: centsAmount.describe("Exact charge before invoice rounding."),
                    periodStart: z.iso.datetime().describe("Inclusive billing period start."),
                    periodEnd: z.iso.datetime().describe("Exclusive billing period end."),
                    invoiceId: id
                      .nullable()
                      .describe("Invoice containing this usage, or null before invoicing."),
                    prepaid: z
                      .boolean()
                      .describe(
                        "True when the charge was deducted from prepaid credit; its invoice lists it without charging it.",
                      ),
                  })
                  .describe("An immutable rated call leg."),
              )
              .describe("Rated call legs, newest first."),
            nextOffset: z.int().nonnegative().nullable().describe("Offset for the next page."),
          })
          .describe("Rated usage page."),
      ),
  },
  subscriptions: {
    list: operation(
      "GET",
      "/billing/subscriptions",
      "List the business's subscription items and coverage. Administrator only.",
    )
      .input(empty)
      .output(
        z
          .object({
            items: z.array(subscriptionSchema).describe("Subscription items, oldest first."),
          })
          .describe("The business's purchased subscription items."),
      ),
    purchase: operation(
      "POST",
      "/billing/subscriptions",
      "Buy the base plan, additional extension capacity, or an add-on at catalog prices. Requires a registered card. Prorate immediately to the current account-local period end. An accepted base plan is required for other products. If billing.nextAction is authenticate, confirm its clientSecret with Stripe.js and pay that invoice again. Retry with the original requestId. Number purchases use provisioning. Administrator only.",
    )
      .input(publicPurchaseSubscriptionSchema)
      .output(subscriptionPurchaseResult.extend({ billing: invoiceCollectionSchema })),
    update: operation(
      "PATCH",
      "/billing/subscriptions/{id}",
      "Enable or stop renewal without changing current coverage or refunding the paid period. Stopping the base plan pauses renewal of its items without changing their individual renew settings. Resuming the plan before period end restores renewal for items whose own renew setting is enabled. Administrator only.",
    )
      .input(
        z.object({
          id,
          renew: z
            .boolean()
            .describe(
              "Set this item's renewal preference. Non-plan items also require the base plan to renew.",
            ),
        }),
      )
      .output(subscriptionSchema),
  },
  invoices: {
    list: operation(
      "GET",
      "/billing/invoices",
      "List the business's invoices, newest first. Deferred small balances are collected on a subsequent invoice. Administrator only.",
    )
      .input(
        z.object({
          limit: z.coerce
            .number()
            .int()
            .min(1)
            .max(100)
            .default(20)
            .describe("Maximum invoices per page."),
          offset: z.coerce.number().int().min(0).default(0).describe("Number of invoices to skip."),
        }),
      )
      .output(
        z
          .object({
            items: z.array(invoiceSchema).describe("Invoice page."),
            nextOffset: z.int().nullable().describe("Offset for the next page."),
          })
          .describe("A page of invoices."),
      ),
    get: operation(
      "GET",
      "/billing/invoices/{id}",
      "Read an invoice with its first charges and its payment attempts. Page through the remaining charges with GET /billing/invoices/{id}/items. Administrator only.",
    )
      .input(z.object({ id }))
      .output(invoiceDetailSchema),
    items: operation(
      "GET",
      "/billing/invoices/{id}/items",
      "Page through an invoice's charges in invoice order, continuing from the nextItemsCursor of the invoice or the nextCursor of the previous page. Usage is itemized by call, so a renewal invoice may hold hundreds of thousands of charges. Administrator only.",
    )
      .input(
        z.object({
          id,
          limit: z.coerce
            .number()
            .int()
            .min(1)
            .max(1000)
            .default(100)
            .describe("Maximum charges per page, from 1 to 1000."),
          cursor: z
            .string()
            .max(100)
            .optional()
            .describe(
              "Opaque cursor from nextItemsCursor or the previous page's nextCursor; omit to start at the first charge.",
            ),
        }),
      )
      .output(
        z
          .object({
            items: z.array(invoiceItemSchema).describe("Charges in invoice order."),
            nextCursor: z.string().nullable().describe("Next-page cursor, or null at the end."),
          })
          .describe("A page of invoice charges."),
      ),
    pay: operation(
      "POST",
      "/billing/invoices/{id}/pay",
      "Collect an open invoice using the saved card. Reconcile pending attempts before retrying. Paid invoices are never charged again; deferred small balances wait for a later invoice. When nextAction is authenticate, use its clientSecret with Stripe.js confirmCardPayment, then repeat this request. Administrator only.",
    )
      .input(z.object({ id }))
      .output(invoiceCollectionSchema),
  },

  catalog: operation(
    "GET",
    "/billing/catalog",
    "Return the public price list: plan, extensions, phone numbers, add-ons, usage prices, and per-minute prices by destination prefix. Recurring items are paid in advance; call usage is postpaid and invoiced after each billing period. No authentication required.",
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
      "Start or resume card onboarding. Administrator only. Confirm the returned clientSecret with Stripe.js confirmCardSetup, then call complete. Card details go directly to the gateway iframe. Replacement preserves the saved card until verified. Returns HTTP 503 when gateway state is uncertain; retry later.",
    )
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
              paymentAuthentication,
              z.object({
                type: z
                  .literal("new_card")
                  .describe("Prior payment was confirmed canceled; request a replacement setup."),
              }),
            ])
            .optional()
            .describe(
              "What the customer must do next to finish signup payment, or absent when nothing is needed.",
            ),
        }),
      ),
  },
};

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

const numberLookupSchema = z.object({
  numberId: id.describe("Provisioning phone number identifier."),
  businessId: id.describe("Business that owns the number."),
  number: e164,
  status: numberStatus,
});

export const provisioningRpc = {
  ownedNumber: oc.input(z.object({ businessId: id, numberId: id })).output(numberLookupSchema),
};

export const numberSnapshotSchema = z
  .object({
    id: id.describe("Phone number identifier."),
    businessId: id.describe("Business that owns the number."),
    number: e164,
    status: numberStatus,
    releaseAt: z.iso
      .datetime()
      .nullable()
      .describe("When the number stops receiving calls, or null while it renews."),
    revision: z.int().positive().describe("Snapshot revision."),
  })
  .describe("Current state of one phone number, published by Provisioning.");

export const availableNumberSchema = z
  .object({
    availableDidId: text.describe(
      "Provider inventory identifier to submit when purchasing this number.",
    ),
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
    .describe("ISO 3166-1 alpha-2 country code, e.g. US, CA or GB."),
  kind: numberKind.default("local").describe("Phone number type to search."),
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
    .describe("Maximum number of search results."),
});

export const numberOrderStatuses = [
  "pending",
  "submitting",
  "processing",
  "routing",
  "active",
  "provider_failed",
  "needs_review",
] as const;
export const numberOrderSchema = z
  .object({
    id: id.describe("Purchase request and order identifier."),
    number: e164,
    kind: numberKind,
    status: z
      .enum(numberOrderStatuses)
      .describe(
        "Purchase progress. Submitting without a provider ID has an unknown outcome and must not be resubmitted blindly. A provider failure ends the order without a charge.",
      ),
    billingInvoiceId: id.nullable().describe("Billing invoice, issued once the number is ready."),
    coverageEnd: z.iso.datetime().nullable().describe("Current coverage end confirmed by Billing."),
    lastError: z.string().nullable().describe("Sanitized fulfillment error."),
    phoneNumber: phoneNumberSchema
      .nullable()
      .describe("Owned number after provider routing completes."),
  })
  .describe(
    "Durable number purchase status. The number is ordered and routed before Billing charges for it.",
  );

export const provisioningApi = {
  numbers: {
    release: operation(
      "DELETE",
      "/numbers/{id}",
      "Stop phone number renewal and schedule release at the end of its current coverage. The number continues working until then. Administrator only. Repeated requests reuse the release schedule.",
    )
      .input(z.object({ id }))
      .output(
        z
          .object({
            number: phoneNumberSchema,
            releaseAt: z.iso
              .datetime()
              .describe(
                "Customer coverage ends at this time; provider reclamation can complete later.",
              ),
          })
          .describe("Scheduled number release."),
      ),
    purchase: operation(
      "POST",
      "/numbers",
      "Buy an available number. The server verifies its provider kind, configured inbound trunk, and Billing eligibility, orders and routes the DID, then invoices and collects the catalog-priced prorated subscription through Billing. A declined payment leaves the number active with an open invoice. Retry using the same requestId and availableDidId to advance the same purchase. Unknown provider outcomes are preserved for reconciliation. Administrator only.",
    )
      .input(
        z
          .object({
            requestId: id.describe("Stable client-generated purchase ID; reuse for retries."),
            availableDidId: text.describe("Inventory identifier returned by number search."),
          })
          .strict(),
      )
      .output(numberOrderSchema),
    orders: {
      get: operation(
        "GET",
        "/numbers/orders/{id}",
        "Read the business's durable number purchase status without placing orders or charging cards. Administrator only.",
      )
        .input(z.object({ id }))
        .output(numberOrderSchema),
    },
    available: operation(
      "GET",
      "/numbers/available",
      "Search phone numbers that can be bought now from the DID provider, by country, local or toll-free, area code, and city or region. Numbers are not reserved: another buyer may take one before it is purchased. Use availableDidId when buying.",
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
      "List the business's phone numbers that are active or scheduled for release, oldest first. Release scheduling is available through DELETE /numbers/{id}; PBX destination routing is managed separately.",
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
  ...operatorBillingApi,
  ...provisioningApi,
};
export type PublicApiOutputs = InferContractRouterOutputs<typeof publicApi>;

export const identityRpc = {
  introspect: oc.input(z.object({ token: z.string().min(1).max(100) })).output(actorSchema),
  /** Fails with UNAUTHORIZED unless the token is a live operator session. */
  operatorIntrospect: oc.input(z.object({ token: z.string().min(1).max(100) })).output(ok),
  user: oc.input(z.object({ id })).output(actorSchema),
  business: oc.input(z.object({ id })).output(
    z.object({
      timezone: text.describe("Immutable IANA business timezone; internal provisioning data only."),
    }),
  ),
};
