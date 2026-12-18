; Windows uninstall: the Call.md skill a person added from Call.md's Connect page to Claude Code
; (%USERPROFILE%\.claude, or CLAUDE_CONFIG_DIR) or Codex (%USERPROFILE%\.agents) goes too, but only a regular
; file that still says "written by Call.md", and its folder only when that leaves it empty. An update
; (${isUpdated}) runs the old uninstaller and keeps them. See recorder/lib/agent-skills.js.
; In NSIS $$ is a literal $, so PowerShell's variables are written $$f and $$env:… here.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    nsExec::Exec `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$$claude = if ($$env:CLAUDE_CONFIG_DIR) { $$env:CLAUDE_CONFIG_DIR } else { Join-Path $$env:USERPROFILE '.claude' }; foreach ($$f in @((Join-Path $$claude 'skills\call-md-calls\SKILL.md'), (Join-Path $$env:USERPROFILE '.agents\skills\call-md-calls\SKILL.md'))) { $$i = Get-Item -LiteralPath $$f -Force -ErrorAction SilentlyContinue; if ($$i -and -not $$i.PSIsContainer -and -not ($$i.Attributes -band [IO.FileAttributes]::ReparsePoint) -and (Select-String -LiteralPath $$f -SimpleMatch -Quiet 'written by Call.md')) { Remove-Item -LiteralPath $$f -Force; $$d = Split-Path -LiteralPath $$f; if (-not (Get-ChildItem -LiteralPath $$d -Force)) { Remove-Item -LiteralPath $$d -Force } } }"`
    Pop $0
  ${endIf}
!macroend

!include "${__FILEDIR__}/setup.nsh"
