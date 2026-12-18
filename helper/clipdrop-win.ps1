# pi-clipdrop Windows helper: serves the laptop's clipboard image and files over loopback TCP.
# The remote pi reaches it through an SSH reverse tunnel (`RemoteForward 127.0.0.1:7799 127.0.0.1:7798`),
# so nothing here listens beyond 127.0.0.1 and no credentials are involved.
#
#   run:          powershell -ExecutionPolicy Bypass -File clipdrop-win.ps1
#   install:      .\install.ps1   (scheduled task at logon, hidden)
#
# Protocol, one request line per connection:
#   PING          -> OK 0
#   PNG           -> OK <len>\n<png bytes>   (clipboard image; ERR when there is none)
#   FILE <path>   -> OK <len>\n<bytes>       (ERR when missing)

param([int]$ListenPort = 7798)
$ErrorActionPreference = "Continue"
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

function Send-Line([System.IO.Stream]$s, [string]$text) {
    $b = [Text.Encoding]::ASCII.GetBytes("$text`n")
    $s.Write($b, 0, $b.Length); $s.Flush()
}

try {
    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $ListenPort)
    $listener.Start()
} catch {
    Write-Error "pi-clipdrop: cannot listen on 127.0.0.1:$ListenPort (already running?)"
    exit 1
}
Write-Host "pi-clipdrop helper listening on 127.0.0.1:$ListenPort"

while ($true) {
    $client = $listener.AcceptTcpClient()
    try {
        $stream = $client.GetStream()
        $reader = [System.IO.StreamReader]::new($stream)
        $cmd = $reader.ReadLine()
        if ($null -eq $cmd) { continue }

        if ($cmd -eq "PING") {
            Send-Line $stream "OK 0"
        } elseif ($cmd -eq "PNG") {
            $img = $null
            try { $img = [System.Windows.Forms.Clipboard]::GetImage() } catch { }
            if ($null -eq $img) {
                Send-Line $stream "ERR no image in clipboard"
            } else {
                $ms = [System.IO.MemoryStream]::new()
                $img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
                $bytes = $ms.ToArray()
                $ms.Dispose(); $img.Dispose()
                Send-Line $stream ("OK {0}" -f $bytes.Length)
                $stream.Write($bytes, 0, $bytes.Length); $stream.Flush()
            }
        } elseif ($cmd.StartsWith("FILE ")) {
            $path = $cmd.Substring(5).Trim().Trim('"').Trim("'")
            if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
                Send-Line $stream "ERR file not found"
            } else {
                $fs = [System.IO.File]::OpenRead($path)
                try {
                    Send-Line $stream ("OK {0}" -f $fs.Length)
                    $fs.CopyTo($stream); $stream.Flush()
                } finally { $fs.Dispose() }
            }
        } else {
            Send-Line $stream "ERR unknown command"
        }
    } catch { } finally { $client.Close() }
}
