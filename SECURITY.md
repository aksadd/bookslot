# Security policy

## Supported versions

Bookslot V3.5 RC1 is a development and private staging release. The public demo is not a production customer service. No production support or response-time guarantee is offered.

## Reporting vulnerabilities

Use GitHub's private vulnerability reporting feature if enabled: https://github.com/aksadd/bookslot/security/advisories/new. Otherwise contact the maintainer privately via https://www.linkedin.com/in/aksad/.

Include the affected version, a concise description, impact and safe reproduction information using synthetic data. Do not include credentials, personal data or raw provider messages. Do not publish sensitive findings in public issues.

Do not test against hosted systems without explicit authorization, access other users' data, disrupt service or send unsolicited messages. Use a disposable local environment for testing.

The maintainer will review reports as availability permits. This policy does not establish a bounty program or authorize testing.

## Operational guidance

See [deployment documentation](docs/DEPLOYMENT.md) and [release readiness](docs/RC1-staging-report.md). Keep secrets out of source control and rotate any exposed credentials.
