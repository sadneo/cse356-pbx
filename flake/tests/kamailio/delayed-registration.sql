-- Sequences count insert attempts even when a transaction rolls back.
CREATE SEQUENCE IF NOT EXISTS public.registration_attempts;
ALTER SEQUENCE public.registration_attempts RESTART WITH 1;
GRANT USAGE ON SEQUENCE public.registration_attempts TO pbx_kamailio;

CREATE OR REPLACE FUNCTION public.delay_registration() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    PERFORM nextval('public.registration_attempts');
    PERFORM pg_sleep(TG_ARGV[0]::double precision);
    RETURN NEW;
END
$$;

CREATE TRIGGER delay_registration BEFORE INSERT ON kamailio.location
FOR EACH ROW EXECUTE FUNCTION public.delay_registration(:'delay');
DELETE FROM kamailio.location WHERE username = 'phone_b';
