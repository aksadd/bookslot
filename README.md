# Bookslot — Make every slot count.

**A modern scheduling and appointment management platform designed to simplify the way people connect.**

[Explore the live demo](https://bookslot.me) · [Report an issue](https://github.com/aksadd/bookslot/issues)

---

## About Bookslot

Bookslot is an independent software engineering project built around a simple idea: scheduling should be effortless.

From managing availability to coordinating appointments and automating notifications, Bookslot brings essential scheduling tools together in a clean, intuitive and responsive experience.

Built from the ground up with reliability, security, scalability and user experience in mind.

## Features

- **Smart scheduling** — Manage availability and appointment slots.
- **Public booking pages** — Simplify the appointment booking experience.
- **Booking management** — Schedule, reschedule and cancel appointments.
- **Interactive dashboard** — Manage appointments from a centralized workspace.
- **Secure authentication** — Multi-factor authentication, email verification and account recovery.
- **Automated notifications** — Transactional emails, appointment updates and reminders.
- **Waitlist management** — Recover available appointment slots.
- **Responsive design** — Desktop and mobile experiences.
- **Personalization** — Light and dark themes with persistent preferences.
- **Multi-tenant architecture** — Isolated business workspaces.

Some functionality is currently restricted to private staging environments.

## Performance

The public interactive demo achieved the following Google Lighthouse scores:

| Category | Desktop | Mobile |
|---|---:|---:|
| Performance | 100 | 98 |
| Accessibility | 100 | 100 |
| Best Practices | 100 | 100 |
| SEO | 100 | 100 |

These measurements apply to the public demo and do not represent full backend performance or security certification.

## Technology stack

| Layer | Technology |
|---|---|
| Frontend | React 19, TypeScript |
| Application framework | TanStack Start |
| Routing | TanStack Router |
| Styling | Tailwind CSS, Radix UI |
| Build system | Vite |
| Authentication | Better Auth |
| Database | PostgreSQL |
| Database infrastructure | Supabase |
| Transactional email | Resend |
| Hosting | Vercel |
| Validation | Zod |
| Testing | Vitest, Node.js Test Runner |
| CI/CD | GitHub Actions |

## Architecture

Bookslot uses a modular architecture with clearly separated application, authentication, database and background-processing responsibilities.

```text
                  Bookslot
                      │
              Web Application
             React / TypeScript
                      │
              Application Server
               TanStack Start
                 │         │
          Authentication   PostgreSQL
                            │
                     Background Jobs
                            │
                       Mail Worker
                            │
                          Resend
```

The architecture incorporates restricted database roles, transactional job queues, signed webhook processing, encrypted email payloads and environment isolation.

## Engineering and quality assurance

Bookslot is developed with an emphasis on correctness, maintainability and reproducible testing.

Previous release-candidate milestones include:

- 340 passing automated tests.
- 68 version-controlled database migrations.
- Concurrent booking protection.
- Transactional notification queues.
- Authentication and authorization regression testing.
- Database isolation and integrity testing.
- Automated CI validation.

Historical test results are not a guarantee that subsequent commits pass. Current validation is available through GitHub Actions.

## Getting started

### Prerequisites

- Node.js 24
- npm
- PostgreSQL 17 for database integration testing

### Installation

```bash
git clone https://github.com/aksadd/bookslot.git
cd bookslot
npm ci
```

### Development

```bash
npm run dev
```

### Build

```bash
npm run build
```

### Testing

```bash
npm test
npm run test:server
npm run test:security
npm run test:booking-client
npm run lint
npx tsc --noEmit
```

Database integration tests require a dedicated disposable local PostgreSQL environment. Consult the technical documentation before configuring backend services.

## Development status

**Current version: V3.5 RC1**

Bookslot is actively under development.

| Component | Status |
|---|---|
| Public interactive demo | Available |
| Application interface | Implemented |
| Authentication | Implemented |
| Booking engine | Implemented |
| Database infrastructure | Implemented |
| Transactional email | Private staging |
| Background workers | Under validation |
| Production acceptance | In progress |
| Video conferencing | Planned |
| Subscription billing | Planned |

Public customer intake remains disabled while production validation continues.

## Roadmap

- Complete production acceptance testing.
- Strengthen operational monitoring.
- Validate backup and disaster recovery procedures.
- Expand calendar integrations.
- Introduce integrated video meetings.
- Expand localization and international support.
- Introduce subscription management.
- Launch the full customer-facing platform.

## Documentation

- [Technical deployment and operations guide](docs/DEPLOYMENT.md)
- [Security policy](SECURITY.md)
- [Release readiness report](docs/RC1-staging-report.md)
- [Environment configuration](docs/environment-variables.md)
- [Latest engineering fixes](docs/RC1-followup-fixes.md)

## License

Bookslot is open-source software licensed under the GNU Affero General Public License v3.0 only (AGPL-3.0-only). See [LICENSE](LICENSE) for the full terms. Third-party dependencies retain their own licenses. Contributions are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md).

## Security

Security is a core consideration throughout Bookslot's development.

Credentials, private keys, customer data and environment secrets must never be committed to this repository.

Please follow the [security policy](SECURITY.md) for private vulnerability reporting.

## Creator

**Mustapha Akram Sadli**

Mathematics student, independent developer and technology enthusiast from Algeria.

Bookslot was created as an independent engineering initiative to explore modern web development, software architecture, automation and reliable scheduling infrastructure.

- [LinkedIn](https://www.linkedin.com/in/aksad/)
- [GitHub](https://github.com/aksadd)
- [Bookslot](https://bookslot.me)

---

**Bookslot — Make every slot count.**

Designed with purpose. Built with curiosity. Continuously improving.

© 2026 Mustapha Akram Sadli. Licensed under AGPL-3.0-only.
