using System.Windows.Forms;

namespace Ts3ScreenShare;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        ApplicationConfiguration.Initialize();
        var options = LaunchOptions.Parse(args);
        Logger.Init(options.Ts3Pid);
        Application.Run(new MainForm(options));
        return 0;
    }
}

internal sealed class LaunchOptions
{
    public string PipeName { get; private set; } = "";
    public int Ts3Pid { get; private set; }
    public bool Background { get; private set; }

    public static LaunchOptions Parse(string[] args)
    {
        var o = new LaunchOptions();
        for (int i = 0; i < args.Length; i++)
        {
            switch (args[i])
            {
                case "--pipe":
                    if (i + 1 < args.Length) o.PipeName = args[++i];
                    break;
                case "--ts3pid":
                    if (i + 1 < args.Length && int.TryParse(args[++i], out int pid)) o.Ts3Pid = pid;
                    break;
                case "--background":
                    o.Background = true;
                    break;
            }
        }
        return o;
    }
}
