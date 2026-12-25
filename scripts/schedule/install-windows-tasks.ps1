# ============================================================
# 晴盘 · Windows 本地计划任务一键注册脚本
# 注册 3 个系统定时任务（均按北京时间本机时钟触发）：
#   1. QingPan-DailyScan-1800  : 每周一至周五 18:00 自动扫描并归档
#   2. QingPan-DailyScan-2100  : 每周一至周五 21:00 自动复核扫描并归档
#   3. QingPan-WeeklyReview    : 每周六 10:00 自动复盘本周数据并保存结论
# ============================================================

param(
  [string]$BaseUrl = "http://localhost:3000"
)

$ErrorActionPreference = "Stop"

function Register-HttpTask {
  param(
    [string]$TaskName,
    [string]$Url,
    [Microsoft.Management.Infrastructure.CimInstance]$Trigger
  )
  $psCmd = "try { Invoke-RestMethod -Uri '$Url' -TimeoutSec 60 | Out-Null } catch { Write-Error `$_.Exception.Message }"
  $action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -WindowStyle Hidden -Command `"$psCmd`""
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $Trigger -Settings $settings -Force | Out-Null
  Write-Output "Registered scheduled task: $TaskName -> $Url"
}

$t18 = New-ScheduledTaskTrigger -Weekly -DaysOfWeek Monday,Tuesday,Wednesday,Thursday,Friday -At 18:00
$t21 = New-ScheduledTaskTrigger -Weekly -DaysOfWeek Monday,Tuesday,Wednesday,Thursday,Friday -At 21:00
$tSat = New-ScheduledTaskTrigger -Weekly -DaysOfWeek Saturday -At 10:00

Register-HttpTask -TaskName "QingPan-DailyScan-1800" -Url "$BaseUrl/api/cron/daily-scan?slot=18:00" -Trigger $t18
Register-HttpTask -TaskName "QingPan-DailyScan-2100" -Url "$BaseUrl/api/cron/daily-scan?slot=21:00" -Trigger $t21
Register-HttpTask -TaskName "QingPan-WeeklyReview"   -Url "$BaseUrl/api/cron/weekly-review" -Trigger $tSat

Write-Output "全部 3 项定时任务注册完成！可在 Windows「任务计划程序」中查看与管理。"
