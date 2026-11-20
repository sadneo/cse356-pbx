CREATE OR REPLACE FUNCTION public.delay_registration() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    PERFORM pg_sleep(TG_ARGV[0]::double precision);
    RETURN NEW;
END
$$;

CREATE TRIGGER delay_registration BEFORE INSERT ON kamailio.location
FOR EACH ROW EXECUTE FUNCTION public.delay_registration(:'delay');
