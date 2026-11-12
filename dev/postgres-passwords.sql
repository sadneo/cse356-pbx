-- Fixed credentials for the isolated local Compose database only.
ALTER ROLE pbx_identity PASSWORD 'pbx-local-dev';
ALTER ROLE pbx_configuration PASSWORD 'pbx-local-dev';
ALTER ROLE pbx_telephony PASSWORD 'pbx-local-dev';
ALTER ROLE pbx_calls_media PASSWORD 'pbx-local-dev';
ALTER ROLE pbx_billing PASSWORD 'pbx-local-dev';
ALTER ROLE pbx_provisioning PASSWORD 'pbx-local-dev';
