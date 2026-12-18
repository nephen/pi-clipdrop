# Install the pi-clipdrop helper to run at logon (hidden), and print the ssh config line it needs.
#   .\install.ps1            install + start
#   .\install.ps1 -Remove    uninstall

param([switch]$Remove)
$taskName = "pi-clipdrop"

if ($Remove) {
    Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
    Write-Host "pi-clipdrop: removed."
    exit 0
}

$dstDir = Join-Path $env:LOCALAPPDATA "pi-clipdrop"
New-Item -ItemType Directory -Force $dstDir | Out-Null
$dst = Join-Path $dstDir "clipdrop-win.ps1"
Copy-Item (Join-Path $PSScriptRoot "clipdrop-win.ps1") $dst -Force

$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-WindowStyle Hidden -NoProfile -ExecutionPolicy Bypass -File `"$dst`""
$trigger = New-ScheduledTaskTrigger -AtLogOn
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $taskName

Write-Host "pi-clipdrop helper installed and running (127.0.0.1:7798, starts at logon)."
Write-Host ""
Write-Host "Now add this to %USERPROFILE%\.ssh\config (under your server's Host block), then reconnect:"
Write-Host "    RemoteForward 127.0.0.1:7799 127.0.0.1:7798"
Write-Host "And on the server:  pi install <this repo or a tarball of it>"
Write-Host "If your sshd rejects reverse forwards: GatewayPorts no is fine, but ensure AllowTcpForwarding is not off."
