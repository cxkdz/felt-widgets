using System.Text.Json;
using System.Globalization;
using Windows.Media.Control;
using Windows.Storage.Streams;

// Project-owned Windows GSMTC bridge. All data stays on the machine.
// Diagnostic NDJSON: ready/sessions; stdin accepts refresh/exit.
// Targeted controls use a separate one-shot CLI so snapshots cannot hide an acknowledgement.
class Program
{
    static readonly JsonSerializerOptions JsonOptions = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };
    static readonly SemaphoreSlim OutputLock = new(1, 1);
    static readonly SemaphoreSlim SnapshotLock = new(1, 1);
    static readonly Dictionary<string, (string Key, string? Value, DateTime At)> ArtCache = new();
    static readonly CancellationTokenSource Lifetime = new();
    static GlobalSystemMediaTransportControlsSessionManager? manager;

    static async Task Main(string[] args)
    {
        Console.OutputEncoding = new System.Text.UTF8Encoding(false);
        if (args.Length > 0 && args[0] == "--seek")
        {
            await SeekMain(args);
            return;
        }
        if (args.Length > 0 && !(args.Length == 1 && args[0] == "--once"))
        {
            await ControlMain(args);
            return;
        }
        try
        {
            manager = await GlobalSystemMediaTransportControlsSessionManager.RequestAsync();
            await Send(new { type = "ready", version = "felt-1.0.0", protocol = 1 });
            await Snapshot();
            if (args.Contains("--once")) return;
            _ = Task.Run(async () =>
            {
                while (!Lifetime.IsCancellationRequested)
                {
                    var line = await Console.In.ReadLineAsync();
                    if (line is null || line == "exit") { Lifetime.Cancel(); break; }
                    if (line == "refresh") await Snapshot();
                }
            });
            while (!Lifetime.IsCancellationRequested)
            {
                await Task.Delay(750, Lifetime.Token);
                await Snapshot();
            }
        }
        catch (OperationCanceledException) { }
        catch (Exception error) { await Send(new { type = "error", fatal = true, message = error.Message }); Environment.ExitCode = 1; }
    }

    static async Task ControlMain(string[] args)
    {
        var action = args.Length >= 2 && args[0] == "--control" ? args[1] : "";
        var sessionId = args.Length == 4 && args[2] == "--session" ? args[3] : "";
        ControlResult result;
        if (args.Length != 4 || args[0] != "--control" || args[2] != "--session" ||
            action is not ("play" or "pause" or "next" or "previous") ||
            sessionId.Length == 0 || sessionId.Length > 512 || sessionId.Any(char.IsControl))
        {
            result = new(false, action.Length <= 16 ? action : "", sessionId.Length <= 512 ? sessionId : "", "invalid-action");
        }
        else
        {
            try
            {
                // Bound the complete WinRT request including manager acquisition.
                result = await ExecuteControl(action, sessionId).WaitAsync(TimeSpan.FromSeconds(6));
            }
            catch (TimeoutException) { result = new(false, action, sessionId, "timeout"); }
            catch { result = new(false, action, sessionId, "unavailable"); }
        }
        await Send(result);
        Environment.ExitCode = result.Ok ? 0 : 1;
    }

    static async Task<ControlResult> ExecuteControl(string action, string sessionId)
    {
        var controlManager = await GlobalSystemMediaTransportControlsSessionManager.RequestAsync();
        // Never fall back to the global/current session: an old UI snapshot must not
        // send a command to a different player when its original session disappears.
        var session = controlManager.GetSessions().FirstOrDefault(candidate =>
            string.Equals(candidate.SourceAppUserModelId, sessionId, StringComparison.Ordinal));
        if (session is null) return new(false, action, sessionId, "no-session");
        var controls = session.GetPlaybackInfo().Controls;
        var supported = action switch
        {
            "play" => controls.IsPlayEnabled,
            "pause" => controls.IsPauseEnabled,
            "next" => controls.IsNextEnabled,
            "previous" => controls.IsPreviousEnabled,
            _ => false,
        };
        if (!supported) return new(false, action, sessionId, "unsupported");
        var accepted = action switch
        {
            "play" => await session.TryPlayAsync(),
            "pause" => await session.TryPauseAsync(),
            "next" => await session.TrySkipNextAsync(),
            "previous" => await session.TrySkipPreviousAsync(),
            _ => false,
        };
        return new(accepted, action, sessionId, accepted ? null : "failed");
    }

    sealed record ControlResult(bool Ok, string Action, string SessionId, string? Error);

    static async Task SeekMain(string[] args)
    {
        var sessionId = args.Length >= 4 && args[2] == "--session" ? args[3] : "";
        var trackIdentity = args.Length >= 6 && args[4] == "--track" ? args[5] : "";
        SeekResult result;
        if (args.Length != 8 || args[0] != "--seek" || args[2] != "--session" || args[4] != "--track" || args[6] != "--duration" ||
            sessionId.Length == 0 || sessionId.Length > 512 || sessionId.Any(char.IsControl) || trackIdentity.Length > 16384 ||
            !double.TryParse(args[1], NumberStyles.Float, CultureInfo.InvariantCulture, out var positionMs) || !double.IsFinite(positionMs) || positionMs < 0 ||
            !double.TryParse(args[7], NumberStyles.Float, CultureInfo.InvariantCulture, out var durationMs) || !double.IsFinite(durationMs) || durationMs <= 0 || durationMs > TimeSpan.MaxValue.TotalMilliseconds)
        {
            result = new(false, "seek", sessionId.Length <= 512 ? sessionId : "", trackIdentity.Length <= 16384 ? trackIdentity : "", null, "invalid-position");
        }
        else
        {
            try { result = await ExecuteSeek(positionMs, durationMs, sessionId, trackIdentity).WaitAsync(TimeSpan.FromSeconds(6)); }
            catch (TimeoutException) { result = new(false, "seek", sessionId, trackIdentity, null, "timeout"); }
            catch { result = new(false, "seek", sessionId, trackIdentity, null, "unavailable"); }
        }
        await Send(result);
        Environment.ExitCode = result.Ok ? 0 : 1;
    }

    static async Task<SeekResult> ExecuteSeek(double positionMs, double durationMs, string sessionId, string trackIdentity)
    {
        string[]? expected;
        try { expected = JsonSerializer.Deserialize<string[]>(trackIdentity); }
        catch { return new(false, "seek", sessionId, trackIdentity, null, "track-changed"); }
        if (expected is not { Length: 3 } || expected.Any(value => value is null || value.Length > 4096))
            return new(false, "seek", sessionId, trackIdentity, null, "track-changed");
        var seekManager = await GlobalSystemMediaTransportControlsSessionManager.RequestAsync();
        var session = seekManager.GetSessions().FirstOrDefault(candidate =>
            string.Equals(candidate.SourceAppUserModelId, sessionId, StringComparison.Ordinal));
        if (session is null) return new(false, "seek", sessionId, trackIdentity, null, "no-session");
        var props = await session.TryGetMediaPropertiesAsync();
        if (props.Title != expected[0] || props.Artist != expected[1] || props.AlbumTitle != expected[2])
            return new(false, "seek", sessionId, trackIdentity, null, "track-changed");
        if (!session.GetPlaybackInfo().Controls.IsPlaybackPositionEnabled)
        {
            // 部分播放器（QQ音乐等）不上报 IsPlaybackPositionEnabled，实际仍支持跳转。
            // 不再据此直接拒绝：先尝试一次，由 TryChangePlaybackPositionAsync 给出真实结果；
            // 真的不支持时它返回 false，调用方仍会收到 unsupported 语义。
            var probeAccepted = await session.TryChangePlaybackPositionAsync(
                checked((long)Math.Round(Math.Clamp(positionMs, 0, durationMs) * TimeSpan.TicksPerMillisecond)));
            return probeAccepted
                ? new(true, "seek", sessionId, trackIdentity, Math.Clamp(positionMs, 0, durationMs), null)
                : new(false, "seek", sessionId, trackIdentity, null, "unsupported");
        }
        var timeline = session.GetTimelineProperties();
        var actualDurationMs = (timeline.EndTime - timeline.StartTime).TotalMilliseconds;
        // Some players advertise seek but omit their Windows timeline. The
        // caller supplies the duration of the already verified catalogue song.
        if (actualDurationMs > 0) durationMs = actualDurationMs;
        var targetMs = Math.Clamp(positionMs, 0, durationMs);
        var targetTicks = checked((long)Math.Round(targetMs * TimeSpan.TicksPerMillisecond));
        // Refresh identity immediately before issuing the mutating command.
        props = await session.TryGetMediaPropertiesAsync();
        if (props.Title != expected[0] || props.Artist != expected[1] || props.AlbumTitle != expected[2])
            return new(false, "seek", sessionId, trackIdentity, null, "track-changed");
        var accepted = await session.TryChangePlaybackPositionAsync(targetTicks);
        return new(accepted, "seek", sessionId, trackIdentity, accepted ? targetMs : null, accepted ? null : "failed");
    }

    sealed record SeekResult(bool Ok, string Action, string SessionId, string TrackIdentity, double? PositionMs, string? Error);

    static async Task Snapshot()
    {
        if (manager is null) return;
        await SnapshotLock.WaitAsync();
        try
        {
        var sessions = new List<object>();
        foreach (var session in manager.GetSessions())
        {
            try
            {
                var props = await session.TryGetMediaPropertiesAsync();
                var playback = session.GetPlaybackInfo();
                var timeline = session.GetTimelineProperties();
                var id = session.SourceAppUserModelId;
                var key = $"{props.Title}\0{props.Artist}\0{props.AlbumTitle}";
                var art = await ReadArt(id, key, props.Thumbnail);
                var sampledAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                var lastUpdatedAt = timeline.LastUpdatedTime.ToUnixTimeMilliseconds();
                var rawPositionMs = timeline.Position.TotalMilliseconds;
                var durationMs = Math.Max(0, (timeline.EndTime - timeline.StartTime).TotalMilliseconds);
                var playing = playback.PlaybackStatus == GlobalSystemMediaTransportControlsSessionPlaybackStatus.Playing;
                var positionMs = rawPositionMs;
                // Position is valid as of LastUpdatedTime, not the read time.
                // Never invent a timeline when the source reports 0 / 0.
                var hasTimeline = durationMs > 0;
                if (hasTimeline && playing && lastUpdatedAt > 0 && sampledAt >= lastUpdatedAt)
                    positionMs += sampledAt - lastUpdatedAt;
                if (hasTimeline) positionMs = Math.Clamp(positionMs, 0, durationMs);
                sessions.Add(new
                {
                    id, sourceAppUserModelId = id,
                    title = props.Title, artist = props.Artist, albumTitle = props.AlbumTitle,
                    playbackStatus = playback.PlaybackStatus.ToString().ToLowerInvariant(),
                    timeline = new
                    {
                        positionMs = hasTimeline ? (double?)positionMs : null,
                        durationMs = hasTimeline ? (double?)durationMs : null,
                        rawPositionMs, sourceUpdatedAtMs = lastUpdatedAt, sampledAtMs = sampledAt, hasTimeline,
                        startTimeMs = timeline.StartTime.TotalMilliseconds,
                        endTimeMs = timeline.EndTime.TotalMilliseconds,
                        minSeekMs = timeline.MinSeekTime.TotalMilliseconds,
                        maxSeekMs = timeline.MaxSeekTime.TotalMilliseconds,
                    },
                    thumbnail = art,
                    controls = new
                    {
                        canPlay = playback.Controls.IsPlayEnabled,
                        canPause = playback.Controls.IsPauseEnabled,
                        canSkipNext = playback.Controls.IsNextEnabled,
                        canSkipPrevious = playback.Controls.IsPreviousEnabled,
                        canSeek = playback.Controls.IsPlaybackPositionEnabled,
                    }
                });
            }
            catch (Exception error) { await Send(new { type = "error", fatal = false, message = error.Message }); }
        }
        await Send(new { type = "sessions", sessions, currentSessionId = manager.GetCurrentSession()?.SourceAppUserModelId });
        }
        finally { SnapshotLock.Release(); }
    }

    static async Task<string?> ReadArt(string id, string key, IRandomAccessStreamReference? reference)
    {
        // Retry a missing thumbnail briefly: players often publish art after metadata.
        if (ArtCache.TryGetValue(id, out var cached) && cached.Key == key &&
            (cached.Value is not null || (DateTime.UtcNow - cached.At).TotalSeconds < 5)) return cached.Value;
        string? value = null;
        if (reference is not null)
        {
            try
            {
                using var stream = await reference.OpenReadAsync();
                if (stream.Size is > 0 and <= 4194304)
                {
                    using var reader = new DataReader(stream.GetInputStreamAt(0));
                    var size = await reader.LoadAsync((uint)stream.Size);
                    var bytes = new byte[size];
                    reader.ReadBytes(bytes);
                    // NetEase can report a comma-separated MIME list (e.g.
                    // "image/jpeg,image/..."). Trust image signatures first.
                    var mime = DetectImage(bytes);
                    if (mime is not null) value = $"data:{mime};base64,{Convert.ToBase64String(bytes)}";
                }
            }
            catch { /* Missing or transient art does not invalidate the track. */ }
        }
        ArtCache[id] = (key, value, DateTime.UtcNow);
        return value;
    }

    static string? DetectImage(byte[] b)
    {
        if (b.Length >= 3 && b[0] == 0xff && b[1] == 0xd8) return "image/jpeg";
        if (b.Length >= 8 && b[0] == 0x89 && b[1] == 0x50 && b[2] == 0x4e && b[3] == 0x47) return "image/png";
        if (b.Length >= 2 && b[0] == 0x42 && b[1] == 0x4d) return "image/bmp";
        if (b.Length >= 3 && b[0] == 0x47 && b[1] == 0x49 && b[2] == 0x46) return "image/gif";
        if (b.Length >= 12 && b[0] == 0x52 && b[1] == 0x49 && b[2] == 0x46 && b[3] == 0x46 && b[8] == 0x57 && b[9] == 0x45 && b[10] == 0x42 && b[11] == 0x50) return "image/webp";
        return null;
    }

    static async Task Send(object value)
    {
        await OutputLock.WaitAsync();
        try { await Console.Out.WriteLineAsync(JsonSerializer.Serialize(value, JsonOptions)); }
        finally { OutputLock.Release(); }
    }
}
