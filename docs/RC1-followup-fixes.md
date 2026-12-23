# RC1 follow-up fixes

Source: bookslot-main (1).zip. No deployment or database changes.

- Integration command now loads the administrator environment required by the reconfirmation and slot rescue tests. A new runner checks local disposable database URLs and generated role names, enumerates integration files without shell glob dependence, and rejects skipped or empty runs.
- Baseline audit uses package-lock.json, records a missing specification as null, uses current package test commands, includes the staging worker and filters inherited environment variables. It is a local test evidence tool, not proof of release acceptance.
- The original requirements specification and tracker remain missing. Existing CI authorization and hosted acceptance blockers remain open.

Validation in this environment: both changed scripts pass node --check; integration runner rejects missing configuration and remote URLs. Full npm installation failed because the environment has Node 22 rather than required Node 24 and the offline npm cache lacks zod 4.6.7. No full test/build pass is claimed for these changes. Run the existing CI workflow on Node 24 and disposable PostgreSQL 17 before merging.
