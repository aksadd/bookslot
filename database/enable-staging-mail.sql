-- Run only after the dedicated worker URL and all sensitive settings are verified.
-- The named schedule is idempotent for the same scheduler owner.
SELECT cron.schedule('bookslot-staging-mail','15 seconds','SELECT bookslot_ops.invoke_mail()');
-- To stop future invocations, run SELECT cron.unschedule('bookslot-staging-mail');
-- After any in-flight invocation ends, health expires automatically within 45 seconds.
