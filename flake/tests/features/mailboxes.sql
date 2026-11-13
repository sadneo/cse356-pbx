-- Calls/media's mailbox projection for the fixture extensions; PBX events are not used here.
INSERT INTO calls_media.voicemail_mailboxes
    (id, business_id, extension_number, display_name, enabled, revision)
SELECT id, business_id, number, display_name, true, 1 FROM telephony.sip_directory;
