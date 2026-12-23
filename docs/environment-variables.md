# Environment configuration reference

Use synthetic local values for development and disposable integration tests. Put staging credentials only in the approved provider secret manager. Do not copy production credentials into local files, CI, issues, logs or this repository. CI creates only an ephemeral PostgreSQL service with a disposable password; it does not read repository or provider secrets.

The following are variable names, not values. Replace each angle-bracket placeholder privately and only where required. Do not commit the resulting environment files.

| Purpose                   | Variables                                                                                                                                     |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Web runtime               | `BOOKSLOT_BACKEND`, `BOOKSLOT_INTAKE`, `BOOKSLOT_BUILD_VERSION`, `DATABASE_URL`, `BETTER_AUTH_URL`, `BETTER_AUTH_SECRET`                      |
| Auth mail                 | `AUTH_MAIL_KEYS_JSON`, `AUTH_MAIL_CURRENT_KEY_ID`, `AUTH_MAIL_TAG_KEY`, `BOOKSLOT_MAIL_MODE`, `BOOKSLOT_MAIL_RECIPIENTS`                      |
| Staging mail worker       | `AUTH_MAIL_WORKER_DATABASE_URL`, `RESEND_API_KEY`, `RESEND_WEBHOOK_SECRET`, `BOOKSLOT_STAGING_INBOX`                                          |
| Isolated PostgreSQL tests | `BOOKSLOT_TEST_ADMIN_URL`, `DATABASE_TEST_URL`, `DATABASE_TEST_MIGRATOR_URL`, `BOOKSLOT_TEST_MAIL_WORKER_URL`, `BOOKSLOT_TEST_JOB_WORKER_URL` |

Example placeholder-only local configuration:

```dotenv
BOOKSLOT_TEST_ADMIN_URL=<local-disposable-postgresql-17-connection>
DATABASE_URL=<local-only-application-connection>
BETTER_AUTH_SECRET=<random-local-test-secret>
```

The integration setup tools validate that the administrator and test roles target localhost and create uniquely named disposable resources. Use the existing `npm run db:test:setup`, `npm run db:test:mail-worker` and `npm run db:test:job-worker` commands; do not point them at hosted databases. See the [README deployment boundaries](../README.md#deployment-boundaries) before configuring any staging variable.
