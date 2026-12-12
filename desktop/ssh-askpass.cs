using System;
using System.IO;
using System.Net;
using System.Text;

// OpenSSH invokes this program with one argument, and reads the answer on stdout.
internal static class SshAskpass
{
    private static int Main(string[] args)
    {
        int port;
        string key = Environment.GetEnvironmentVariable("PAPILOT_SSH_ASKPASS_KEY");
        if (args.Length != 1 || key == null || !Int32.TryParse(Environment.GetEnvironmentVariable("PAPILOT_SSH_ASKPASS_PORT"), out port) || port < 1 || port > 65535)
            return 1;
        try
        {
            var request = (HttpWebRequest) WebRequest.Create("http://127.0.0.1:" + port + "/prompt");
            request.Method = "POST";
            request.Proxy = null;
            request.AllowAutoRedirect = false;
            request.Timeout = 300000;
            request.ReadWriteTimeout = 300000;
            request.Headers["X-Papilot-Askpass-Key"] = key;
            request.Headers["X-Papilot-Askpass-Hint"] = Environment.GetEnvironmentVariable("SSH_ASKPASS_PROMPT") ?? "";
            byte[] prompt = Encoding.UTF8.GetBytes(args[0]);
            request.ContentLength = prompt.Length;
            using (Stream body = request.GetRequestStream()) body.Write(prompt, 0, prompt.Length);
            using (var result = (HttpWebResponse) request.GetResponse())
            using (Stream answer = result.GetResponseStream())
            using (Stream output = Console.OpenStandardOutput())
            {
                if (result.StatusCode != HttpStatusCode.OK) return 1;
                answer.CopyTo(output);
                output.WriteByte(10);
                output.Flush();
            }
            return 0;
        }
        catch { return 1; }
    }
}
