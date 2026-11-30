using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;
[assembly: AssemblyTitle("Felt Board")]
[assembly: AssemblyProduct("Felt Board")]
[assembly: AssemblyVersion("1.0.0.0")]
internal static class Launcher {
    [DllImport("shell32.dll")] private static extern int SHGetKnownFolderPath(ref Guid id, uint flags, IntPtr token, out IntPtr path);
    private static string Quote(string value) {
        StringBuilder result = new StringBuilder("\""); int slashes = 0;
        foreach (char c in value) { if (c == '\\') { slashes++; continue; } if (c == '"') { result.Append('\\', slashes * 2 + 1); result.Append(c); } else { result.Append('\\', slashes); result.Append(c); } slashes = 0; }
        result.Append('\\', slashes * 2); return result.Append('"').ToString();
    }
    private static string DataDirectory() {
        string custom = Environment.GetEnvironmentVariable("FELT_DATA_DIR");
        if (!String.IsNullOrEmpty(custom) && Path.IsPathRooted(custom)) return Path.GetFullPath(custom);
        Guid localLow = new Guid("A520A1A4-1780-4FF6-BD18-167343C5AF16"); IntPtr pointer;
        int hr = SHGetKnownFolderPath(ref localLow, 0, IntPtr.Zero, out pointer);
        if (hr != 0) Marshal.ThrowExceptionForHR(hr);
        try { return Path.Combine(Marshal.PtrToStringUni(pointer), "FeltBoard"); } finally { Marshal.FreeCoTaskMem(pointer); }
    }
    [STAThread] private static int Main(string[] args) {
        string data = null;
        try {
            string root = AppDomain.CurrentDomain.BaseDirectory;
            data = DataDirectory(); Directory.CreateDirectory(data);
            string node = Path.Combine(root, "runtime", "node.exe");
            string script = Path.Combine(root, "app", "scripts", "distribution-launch.cjs");
            if (!File.Exists(node) || !File.Exists(script)) throw new FileNotFoundException("安装文件不完整，请重新安装毛毡板。");
            ProcessStartInfo info = new ProcessStartInfo(node);
            info.Arguments = Quote(script);
            foreach (string arg in args) info.Arguments += " " + Quote(arg);
            info.WorkingDirectory = root; info.UseShellExecute = false; info.CreateNoWindow = true; info.WindowStyle = ProcessWindowStyle.Hidden;
            info.EnvironmentVariables["FELT_DATA_DIR"] = data;
            info.EnvironmentVariables.Remove("ELECTRON_RUN_AS_NODE");
            using (Process child = Process.Start(info)) {
                child.WaitForExit();
                if (child.ExitCode != 0 && Array.IndexOf(args, "--distribution-selftest") < 0)
                    MessageBox.Show("毛毡板未能正常启动。\n请查看用户数据目录中的 distribution.log 与 run-error.log。\n\n" + data, "毛毡板", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return child.ExitCode;
            }
        } catch (Exception error) {
            try { if (data != null) File.AppendAllText(Path.Combine(data, "distribution.log"), DateTime.UtcNow.ToString("o") + " launcher " + error + Environment.NewLine); } catch {}
            MessageBox.Show("毛毡板未能启动。\n" + error.Message + "\n\n请重新安装；个人数据会保留。", "毛毡板", MessageBoxButtons.OK, MessageBoxIcon.Error); return 1;
        }
    }
}
