# Limitations

- **Only mumh5 shows the player.** Other Mumble clients work as before but have no media.
- **No DRM**, and no page addresses of video sites: an address must lead to a media file, a stream or a playlist.
- **Radio plays in each client**, not through this server. Starting, stopping and changing the station happen for everyone at once, but stations send no common time, so two people can hear the same thing some seconds apart. Each listener connects to the station, which sees their IP address and counts them. The song title inside the stream is not shown. A browser does not open a station without HTTPS, and Firefox plays no HLS; the desktop app plays both, HLS only from stations that allow other sites (CORS).
- **Files are off** unless `MEDIA_FILES=on`: no uploads, and links to files, videos and recordings are refused with `files-off`. What was there before stays stored but hidden until files are on again. The points about bandwidth, video, sound tracks and mumpeer below only matter with files on.
- **Titles for add-ons** do not pass through this server. An add-on in every listener's client plays them, so each of them connects to wherever the add-on gets them from, and people without the add-on see only the title. The client that adds a title names it; the server cannot check that. Listeners are a fraction of a second apart, not exact as with one stream.
- **Upload bandwidth grows with the listeners.** About 0.2 Mbit/s for sound and up to 2.7 Mbit/s with video at the default settings, each. Someone who hides the picture gets no video.
- **One quality per channel.** There is no second, smaller encode for slow connections. Lower `MEDIA_VIDEO_KBPS` or `MEDIA_VIDEO_HEIGHT` for everyone.
- **Video is encoded on the CPU** (VP8 by default). Expect roughly one to two cores per channel that plays 720p video. Sound needs very little.
- **One sound track and no subtitles**: the first track of a file is used.
- **Changes in Mumble take up to about a second** to have an effect (moving, permissions, new channels), because Ice callbacks cannot reach a Node client and the service polls.
- **Group rules** know plain group names, `all`, `auth`, `in`, `out`, `$<certificate hash>` and `perm:<permission>`. Mumble's `~`, `!`, `#` and `sub,…` forms are refused instead of being misread.
- **The shared volume is applied by the client.** The server limits the value; a manipulated client can make it louder for itself only.
- **Live sources cannot be paused in place**: play continues with what is on air.
- **After a restart** of the service playback is paused, not resumed, so that nothing plays without someone wanting it.
- **One Mumble virtual server per process.** Run a second instance with another `MUMBLE_SERVER_ID` and data directory.
- **Mumpeer-only listeners** need a media server on the Mumble server's host name, since the control connection (HTTPS) is always direct. mumh5 does not contact another host in that mode and says so in Server information.
- **Mumpeer needs a client certificate.** mumh5 always has one; a guest without a certificate can only use the direct route.
