# Changelog

## Unreleased

First version: shared audio, radio and video per channel of a stock Mumble server, with queue, library, playlists, uploads, rights by Mumble groups and permissions, WebRTC directly or through mumpeer. It plays as long as anyone is in the channel.

Titles that an add-on in the clients plays, in the same queue: the server keeps queue, position and rights, and knows of the media only what the client that adds it says. `MEDIA_ADDONS=off` turns that off. This replaces the YouTube links of earlier builds and their `MEDIA_YOUTUBE…` settings; YouTube titles saved by those builds are dropped.
