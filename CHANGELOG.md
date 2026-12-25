# Changelog

## Unreleased

First version: a shared player per channel of a stock Mumble server, with queue, library, playlists and rights by Mumble groups and permissions. It plays as long as anyone is in the channel.

Internet radio plays in each client, started and stopped for everyone at once; the service only looks at the address when it is added.

Files, video and uploads, sent over WebRTC directly or through mumpeer, only with `MEDIA_FILES=on`. It is off by default. Entries that need it are hidden while it is off, not deleted.

Titles that an add-on in the clients plays, in the same queue: the server keeps queue, position and rights, and knows of the media only what the client that adds it says. `MEDIA_ADDONS=off` turns that off. This replaces the YouTube links of earlier builds and their `MEDIA_YOUTUBE…` settings; YouTube titles saved by those builds are dropped.

`deploy/local` starts a Mumble server, this service and mumh5 in the browser on one computer, for trying it out.

Security: malformed requests and answers of media servers no longer end the service, long playlists no longer block it, and ffmpeg can only reach the network through the guarded proxy, which now does TLS and checks certificates. The public addresses of the machine itself are refused unless they are in `MEDIA_ALLOW_HOSTS`. Cover lookups and playlists have limits, and one listener can no longer cut a title short, not even by coming back under new sessions.
