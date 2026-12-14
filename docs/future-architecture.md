# Future backend architecture

This document describes a possible direction for a future BookSlot service. It is intentionally separate from the current static website: none of the services, integrations, data flows or security controls below are implemented by this repository. The landing-page interactions are local demonstrations and must not be treated as real bookings, calls or integrations.

## Possible service boundaries

```text
Web and mobile clients
        │
REST API ── identity and workspace service
   ├─────── scheduling and calendar service
   ├─────── meeting and collaboration service
   ├─────── billing and payments service
   ├─────── contacts and discovery service
   └─────── AI and automation service
        │
PostgreSQL · Redis/jobs · object storage · LiveKit/WebRTC
```

Begin with a modular application and explicit service boundaries rather than splitting into independently deployed services prematurely. Keep provider adapters behind interfaces, make external events idempotent, and treat tenant and user authorization as part of every data access path.

## Data, identity and workspaces

- Use PostgreSQL as the transactional source of truth. Model users, workspaces, memberships, roles, booking types, availability rules, bookings, participants, meeting records, contacts, invoices, and audit events with explicit foreign keys and lifecycle timestamps.
- Put a `workspace_id` on tenant-owned records and enforce workspace scoping in the API and data-access layer. Consider database row-level security as defense in depth; do not rely on client-supplied tenant identifiers for authorization.
- Use a maintained authentication provider or a carefully reviewed OIDC implementation. Support verified email, secure session rotation, MFA where appropriate, invitation flows, and workspace roles. Keep identity records separate from workspace membership so a person can belong to multiple workspaces.
- Apply migrations through a reviewed, versioned process. Define backup, restore, retention and deletion procedures before storing customer records.

## Scheduling and calendar synchronization

- Keep BookSlot's availability and bookings as the canonical product model; treat Google and Microsoft calendars as external constraints and destinations, not as the only source of truth.
- Implement separate Google Calendar and Microsoft Graph adapters behind a provider-neutral interface. Use least-privilege OAuth scopes, encrypted refresh tokens, token revocation, provider rate-limit handling and incremental synchronization with reconciliation.
- Make booking creation transactional. Use idempotency keys and conflict checks to prevent double booking; handle time zones with IANA identifiers and persist instants in UTC.
- Process provider notifications asynchronously, verify their signatures or tokens, and tolerate duplicate and out-of-order events.

## Meetings and background work

- A future BookSlot Meet service could use LiveKit for managed SFU infrastructure and WebRTC for browser media. Keep room authorization, short-lived room tokens, participant admission and room lifecycle on the server.
- Do not expose provider credentials to clients. Plan for regional routing, bandwidth limits, abuse reporting, guest controls and resilient reconnection behavior.
- Use Redis for short-lived coordination, rate limiting, locks and queue backends only where needed; PostgreSQL remains the durable record. Run background jobs for reminders, calendar sync, webhook delivery, transcript processing and cleanup with retries, dead-letter handling and idempotent handlers.
- Use a transactional outbox or equivalent to reliably publish domain events after database commits. Record job status and make retry behavior observable.

## Payments, communication and AI

- Define a payment-provider adapter for future providers such as Stripe or Adyen. Persist provider IDs and local payment state, verify signed webhooks, reconcile refunds and disputes, and never store card numbers or security codes.
- Put transactional email behind a provider interface. Use verified sending domains, templates, unsubscribe or preference controls where required, delivery tracking and safe retry semantics. Email providers and payment processors are future choices, not current integrations.
- Put transcription, translation, summarization and action-item features behind an AI-provider abstraction. Record model/provider metadata and costs, define retention and deletion policies, and make AI-generated content reviewable by users.
- Obtain clear, purpose-specific consent before recording or transcription. Show recording status to participants, support host and guest controls, document data residency and subprocessors, and provide deletion and export paths.
- Do not send customer content to an AI provider without an explicit product purpose, disclosed processing terms and appropriate user consent.

## APIs and automation

- Version a documented REST API for workspaces, availability, bookings, meetings, contacts and billing. Use workspace-aware authorization, pagination, validation, stable error formats, request IDs and rate limits.
- Sign outbound webhooks with a per-endpoint secret, include event IDs and timestamps, support secret rotation, and document retry windows. Provide delivery history and replay controls to workspace administrators.
- For inbound webhooks, verify authenticity before processing and keep handlers idempotent. Scope API tokens to a workspace and minimum required permissions; support expiration and revocation.
- Treat user-authored automation as untrusted input. Restrict destinations and permissions, prevent server-side request forgery, cap execution time and retries, and log changes without recording secrets.

## Security and privacy baseline

- Threat-model authentication, workspace isolation, OAuth token storage, meeting admission, billing webhooks, file uploads, integrations and AI data flows before implementation.
- Use TLS in transit, managed encryption at rest, secret management outside source control, least-privilege service identities, dependency and code scanning, and a documented incident-response process.
- Minimize personal data, define retention by data category, provide export and deletion workflows, and avoid recording by default. Assess applicable privacy and accessibility requirements for each launch region.
- Keep audit trails for security-sensitive changes. Redact access tokens, meeting credentials, payment details and personal content from logs and telemetry.
- Establish security review, backup/restore drills, monitoring and alerting before enabling production bookings, meetings, payments or integrations.
