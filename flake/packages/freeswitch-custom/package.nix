{ freeswitch }:

(freeswitch.override {
  modules =
    m: with m; [
      loggers.console
      loggers.logfile
      xml_int.rpc
      xml_int.curl
      event_handlers.json_cdr
      event_handlers.event_socket
      endpoints.sofia
      applications.commands
      applications.db
      applications.dptools
      applications.expr
      applications.hash
      applications.esf
      applications.httapi
      applications.spandsp
      dialplans.xml
      formats.sndfile
      formats.native_file
      formats.local_stream
      formats.tone_stream
      say.en
    ];
}).overrideAttrs
  (old: {
    patches = (old.patches or [ ]) ++ [
      # FreeSWITCH sleeps 250 ms before answering a hold or resume re-INVITE, to keep a resume from
      # missing hold music that has not started yet. The patch waits only while the music is
      # still starting.
      ./hold-without-sleep.patch
    ];
  })
