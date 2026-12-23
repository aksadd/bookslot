GRANT SELECT,UPDATE(state,due_at,attempts,first_attempt_at,lease,reference_hash,recipient_tag) ON public.booking_mail_jobs TO bookslot_mail_b001;
GRANT EXECUTE ON FUNCTION public.bookslot_booking_recipient(uuid,uuid) TO bookslot_mail_b001;
