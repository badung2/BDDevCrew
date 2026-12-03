$ErrorActionPreference = 'Stop'
$directory = Join-Path $env:ProgramData 'OpenAI\Codex'
$destination = Join-Path $directory 'hooks.json'
$matcher = '^(Bash|shell|shell_command|exec_command|apply_patch|Read|Edit|Write|Grep|Glob|read_file|write_file|edit_file|list_dir|grep_files|file_search)$'

$script = @'
if ($env:BDDEVCREW_CODEX_HARNESS -eq '1') {
    $reason = 'BDDevCrew blocks direct local tools. Use your configured MCP tools according to your assigned permissions.'
    @{ hookSpecificOutput = @{
        hookEventName = 'PreToolUse'
        permissionDecision = 'deny'
        permissionDecisionReason = $reason
    }} | ConvertTo-Json -Compress
}
'@
$encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($script))
$command = "powershell.exe -NoProfile -NonInteractive -EncodedCommand $encoded"
$definition = [pscustomobject]@{
    matcher = $matcher
    hooks = @([pscustomobject]@{
        type = 'command'
        command = $command
        timeout = 10
        statusMessage = 'BDDevCrew local tool policy'
    })
}

[void][IO.Directory]::CreateDirectory($directory)
$config = if (Test-Path -LiteralPath $destination) {
    Get-Content -Raw -Encoding UTF8 -LiteralPath $destination | ConvertFrom-Json
} else {
    [pscustomobject]@{ hooks = [pscustomobject]@{} }
}
if ($null -eq $config.hooks) {
    $config | Add-Member -Force NoteProperty hooks ([pscustomobject]@{})
}
$existing = @($config.hooks.PreToolUse | Where-Object { $null -ne $_ })
if ($existing | Where-Object { $_.matcher -eq $matcher -and $_.hooks.command -contains $command }) {
    Write-Output "BDDevCrew Codex hook already installed at $destination"
    return
}
$config.hooks | Add-Member -Force NoteProperty PreToolUse ($existing + $definition)
$temporary = Join-Path $directory ('.bddevcrew-hooks-' + [guid]::NewGuid() + '.json')
[IO.File]::WriteAllText($temporary, ($config | ConvertTo-Json -Depth 64), [Text.UTF8Encoding]::new($false))
if (Test-Path -LiteralPath $destination) {
    $backup = Join-Path $directory ('hooks.json.bddevcrew-' + [guid]::NewGuid() + '.bak')
    [IO.File]::Replace($temporary, $destination, $backup)
} else {
    [IO.File]::Move($temporary, $destination)
}
Write-Output "Installed BDDevCrew Codex hook at $destination"
