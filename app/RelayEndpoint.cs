using System.Text.RegularExpressions;

namespace Ts3ScreenShare;

internal sealed class RelayEndpoint
{
    internal string Url { get; }
    private readonly Uri _page;

    private RelayEndpoint(Uri page)
    {
        _page = page;
        Url = page.AbsoluteUri;
    }

    internal static RelayEndpoint? Parse(string raw)
    {
        raw = raw.Trim();
        if (raw.Length > 220 || !Regex.IsMatch(raw,
            @"\Ahttps://[a-zA-Z0-9.-]+(?::[0-9]{1,5})?(?:/|/ts-share/?)?\z") ||
            !Uri.TryCreate(raw, UriKind.Absolute, out var u) || u.Port < 1 ||
            u.HostNameType is not (UriHostNameType.Dns or UriHostNameType.IPv4) ||
            u.Host.EndsWith('.')) return null;
        return new RelayEndpoint(new Uri(u, "/ts-share/"));
    }

    internal bool SameOrigin(string raw) =>
        Uri.TryCreate(raw, UriKind.Absolute, out var u) && u.Scheme == "https" &&
        u.Host == _page.Host && u.Port == _page.Port && u.UserInfo.Length == 0;

    internal bool IsInvite(string address) =>
        address.StartsWith(Url + "#watch=", StringComparison.Ordinal) &&
        Regex.IsMatch(address[(Url.Length + 7)..], @"\A[A-Za-z0-9_-]{32}\z");
}
