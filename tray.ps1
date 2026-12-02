# 飞书群看板 · 托盘启动器：后台跑 server.mjs（不弹黑窗口），右下角托盘图标控制。
# 由「启动看板.vbs」调用；也可以：powershell -ExecutionPolicy Bypass -File tray.ps1
# -Silent：开机自启用，只在后台跑，不自动打开浏览器
param([switch]$Silent)
Add-Type -AssemblyName System.Windows.Forms, System.Drawing

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$url  = 'http://127.0.0.1:5178'
$port = 5178
$log  = Join-Path $root 'data\server.log'
New-Item -ItemType Directory -Force (Join-Path $root 'data') | Out-Null

# 只允许一个托盘：已经在跑就直接打开页面
$created = $false
$mutex = New-Object System.Threading.Mutex($true, 'Local\feishu-board-tray', [ref]$created)
if (-not $created) { if (-not $Silent) { Start-Process $url }; return }

function Test-Port {
  try { $c = New-Object System.Net.Sockets.TcpClient; $c.Connect('127.0.0.1', $port); $c.Close(); return $true } catch { return $false }
}

$script:proc = $null
function Start-Server {
  if (Test-Port) { return }  # 端口已被别的看板进程（比如 start.bat 开的）占着，就直接用它
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $env:ComSpec
  $psi.Arguments = '/c node server.mjs --no-open > "' + $log + '" 2>&1'
  $psi.WorkingDirectory = $root
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.EnvironmentVariables['NODE_USE_ENV_PROXY'] = '1'
  $script:proc = [System.Diagnostics.Process]::Start($psi)
}
function Stop-Server {
  if ($script:proc -and -not $script:proc.HasExited) {
    & taskkill.exe /PID $script:proc.Id /T /F | Out-Null
  }
  $script:proc = $null
}
function Open-Board {
  for ($i = 0; $i -lt 40 -and -not (Test-Port); $i++) { Start-Sleep -Milliseconds 250 }
  Start-Process $url
}

# 托盘图标：深色圆角方块 + 三根柱子，和页面左上角的标志一致
$bmp = New-Object System.Drawing.Bitmap 32, 32
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = 'AntiAlias'
$bg = New-Object System.Drawing.Drawing2D.GraphicsPath
$r = 8
$bg.AddArc(0, 0, $r * 2, $r * 2, 180, 90); $bg.AddArc(31 - $r * 2, 0, $r * 2, $r * 2, 270, 90)
$bg.AddArc(31 - $r * 2, 31 - $r * 2, $r * 2, $r * 2, 0, 90); $bg.AddArc(0, 31 - $r * 2, $r * 2, $r * 2, 90, 90)
$g.FillPath((New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(27, 26, 23))), $bg)
$white = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(244, 242, 236))
$g.FillRectangle($white, 6, 7, 5, 18); $g.FillRectangle($white, 13, 7, 5, 12); $g.FillRectangle($white, 20, 7, 6, 8)
$g.Dispose()
$icon = [System.Drawing.Icon]::FromHandle($bmp.GetHicon())

$tray = New-Object System.Windows.Forms.NotifyIcon
$tray.Icon = $icon
$tray.Text = '飞书群看板 · 运行中'
$tray.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$miOpen = $menu.Items.Add('打开看板')
$miOpen.Font = New-Object System.Drawing.Font($miOpen.Font, [System.Drawing.FontStyle]::Bold)
$miLog = $menu.Items.Add('查看运行日志')
$miRestart = $menu.Items.Add('重启服务')
[void]$menu.Items.Add('-')
$miExit = $menu.Items.Add('退出')
$tray.ContextMenuStrip = $menu

$miOpen.add_Click({ Open-Board })
$tray.add_DoubleClick({ Open-Board })
$tray.add_BalloonTipClicked({ Open-Board })
$miLog.add_Click({ if (Test-Path $log) { Start-Process notepad.exe $log } })
$miRestart.add_Click({
  Stop-Server; Start-Sleep -Milliseconds 500; Start-Server
  $tray.Text = '飞书群看板 · 运行中'
  $tray.ShowBalloonTip(2000, '飞书群看板', '服务已重启', 'Info')
})
$miExit.add_Click({
  Stop-Server
  $tray.Visible = $false
  [System.Windows.Forms.Application]::Exit()
})

# 每 5 秒看一眼服务还在不在，意外退出就提示
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 5000
$timer.add_Tick({
  if ($script:proc -and $script:proc.HasExited) {
    $script:proc = $null
    $tray.Text = '飞书群看板 · 已停止'
    $tray.ShowBalloonTip(5000, '飞书群看板已停止', '右键托盘图标选「重启服务」，或「查看运行日志」看原因', 'Warning')
  }
})
$timer.Start()

Start-Server
if (-not $Silent) { Open-Board }
$tray.ShowBalloonTip(3000, '飞书群看板', '已在后台运行。关掉浏览器也不影响，右键这里可以退出', 'Info')
[System.Windows.Forms.Application]::Run()

$timer.Stop()
$tray.Dispose()
$mutex.ReleaseMutex()
